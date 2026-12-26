//! One owned child per region and login profile. No connection to an existing browser or arbitrary endpoint.
use anyhow::{Result, anyhow, bail, ensure};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    net::TcpStream,
    process::{Child, Command},
    time::{sleep, timeout},
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

pub fn executable() -> Option<PathBuf> {
    let mut paths = Vec::new();
    for key in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        if let Some(dir) = std::env::var_os(key) {
            for bin in [
                "Google/Chrome/Application/chrome.exe",
                "Microsoft/Edge/Application/msedge.exe",
            ] {
                paths.push(PathBuf::from(&dir).join(bin));
            }
        }
    }
    paths.extend(
        [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/usr/bin/google-chrome",
            "/usr/bin/chromium",
        ]
        .map(PathBuf::from),
    );
    paths.into_iter().find(|p| p.is_file())
}

pub fn proxy(value: &str) -> Result<String> {
    let value = value.trim();
    let (scheme, address) = value
        .split_once("://")
        .ok_or_else(|| anyhow!("请填写协议、服务器和端口"))?;
    ensure!(
        matches!(scheme, "http" | "https" | "socks5")
            && address
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || ".-:[]".contains(c)),
        "只支持单个 HTTP、HTTPS 或 SOCKS5 代理，不要填写密码或回退规则"
    );
    let (host, port) = address
        .rsplit_once(':')
        .ok_or_else(|| anyhow!("缺少端口"))?;
    ensure!(
        !host.is_empty() && port.parse::<u16>().is_ok_and(|v| v > 0),
        "代理端口无效"
    );
    let parsed = tauri::Url::parse(value).map_err(|_| anyhow!("代理地址无效"))?;
    ensure!(parsed.host_str().is_some(), "代理地址无效");
    Ok(value.to_owned())
}

fn login_origin(key: &str, expected: &tauri::Url, current: &tauri::Url) -> bool {
    current.origin() == expected.origin()
        || matches!(
            (key, current.origin().ascii_serialization().as_str()),
            ("weibo", "https://www.weibo.com") | ("bilibili", "https://space.bilibili.com")
        )
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
pub struct Browser {
    child: Child,
    socket: Socket,
    seq: u64,
    tabs: HashMap<String, String>,
    // Only targets created for unattended account reads can be auto-closed.
    unattended: HashSet<String>,
    research: HashMap<String, String>,
    pub owner: String,
    pub network: String,
}
impl Browser {
    pub fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
    pub async fn start(dir: &Path, owner: &str, network: &str) -> Result<Self> {
        let bin = executable().ok_or_else(|| anyhow!("未找到 Chrome 或 Edge，请先安装"))?;
        std::fs::create_dir_all(dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        }
        let port_file = dir.join("DevToolsActivePort");
        let previous = std::fs::read_to_string(&port_file).ok();
        let mut cmd = Command::new(bin);
        cmd.arg(format!("--user-data-dir={}", dir.display())).args([
            "--remote-debugging-address=127.0.0.1",
            "--remote-debugging-port=0",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-mode",
            "--disable-sync",
            "--disable-extensions",
            "--disable-background-networking",
        ]);
        if network.is_empty() {
            cmd.arg("--no-proxy-server");
        } else {
            cmd.arg(format!("--proxy-server={}", proxy(network)?))
                .args([
                    "--proxy-bypass-list=<-loopback>",
                    "--disable-quic",
                    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                ]);
        }
        #[cfg(test)]
        cmd.args(["--headless=new", "--disable-gpu"]);
        let mut child = cmd
            .arg("about:blank")
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        for _ in 0..100 {
            sleep(Duration::from_millis(100)).await;
            ensure!(
                child.try_wait()?.is_none(),
                "专用目录已被占用，请关闭旧的 LOOP 浏览器后重试"
            );
            let Ok(info) = std::fs::read_to_string(&port_file) else {
                continue;
            };
            if previous.as_ref() == Some(&info) {
                continue;
            }
            let mut lines = info.lines();
            let Some(port) = lines.next().and_then(|x| x.parse::<u16>().ok()) else {
                continue;
            };
            let Some(path) = lines
                .next()
                .and_then(|x| x.strip_prefix("/devtools/browser/"))
            else {
                continue;
            };
            ensure!(
                path.len() == 36 && path.chars().all(|c| c.is_ascii_hexdigit() || c == '-'),
                "浏览器启动信息异常"
            );
            if let Ok(Ok((socket, _))) = timeout(
                Duration::from_secs(2),
                connect_async(format!("ws://127.0.0.1:{port}/devtools/browser/{path}")),
            )
            .await
            {
                return Ok(Self {
                    child,
                    socket,
                    seq: 0,
                    tabs: HashMap::new(),
                    unattended: HashSet::new(),
                    research: HashMap::new(),
                    owner: owner.into(),
                    network: network.into(),
                });
            }
        }
        bail!("浏览器启动超时，请检查 Chrome 或 Edge")
    }
    pub async fn close(mut self) {
        let _ = timeout(
            Duration::from_secs(2),
            self.call(None, "Browser.close", json!({})),
        )
        .await;
        if timeout(Duration::from_secs(3), self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.kill().await;
        }
    }
    async fn call(&mut self, session: Option<&str>, method: &str, params: Value) -> Result<Value> {
        self.seq += 1;
        let id = self.seq;
        let mut request = json!({"id":id,"method":method,"params":params});
        if let Some(s) = session {
            request["sessionId"] = json!(s)
        }
        timeout(Duration::from_secs(12), async {
            self.socket
                .send(Message::Text(request.to_string().into()))
                .await?;
            while let Some(msg) = self.socket.next().await {
                if let Message::Text(t) = msg? {
                    let data: Value = serde_json::from_str(&t)?;
                    if data["id"] == id {
                        ensure!(
                            data.get("error").is_none(),
                            "页面已关闭或操作不可用，请重新打开页面"
                        );
                        return Ok(data["result"].clone());
                    }
                }
            }
            bail!("浏览器连接已关闭")
        })
        .await
        .map_err(|_| anyhow!("浏览器未响应，请核实当前页面"))?
    }
    /// A login redirect can leave the original tab behind. Only consider the
    /// platform's own home pages or its direct popups in this owned browser.
    /// Other managed targets may contain a draft or an analytics task.
    pub async fn probe_login(&mut self, key: &str, url: &str, script: &str) -> Result<Value> {
        let original = self.tabs.get(key).cloned();
        let origin = tauri::Url::parse(url)?;
        let targets = self.call(None, "Target.getTargets", json!({})).await?;
        let mut candidates = Vec::new();
        for tab in targets["targetInfos"].as_array().into_iter().flatten() {
            let Some(id) = tab["targetId"].as_str() else {
                continue;
            };
            if tab["type"] != "page" {
                continue;
            }
            if Some(id) == original.as_deref() {
                candidates.insert(0, id);
                continue;
            }
            if self.tabs.values().any(|v| v == id) {
                continue;
            }
            let Ok(u) = tauri::Url::parse(tab["url"].as_str().unwrap_or_default()) else {
                continue;
            };
            if !login_origin(key, &origin, &u) {
                continue;
            }
            let home = match key {
                "xhs" => matches!(u.path(), "/" | "/new/home" | "/home"),
                "channels" => matches!(
                    u.path().trim_end_matches('/'),
                    "" | "/platform" | "/platform/home"
                ),
                "bilibili" => {
                    let path = u.path().trim_matches('/');
                    if u.host_str() == Some("space.bilibili.com") {
                        path.bytes().all(|c| c.is_ascii_digit())
                    } else {
                        matches!(path, "" | "platform" | "platform/home")
                    }
                }
                "weibo" => {
                    matches!(u.path(), "/" | "/set/index" | "/mygroups")
                        || u.path().starts_with("/u/")
                }
                _ => false,
            };
            if home || original.as_deref().is_some_and(|id| tab["openerId"] == id) {
                candidates.push(id);
            }
        }
        // Bound work per poll without silently ignoring a conflicting account.
        if candidates.len() > 6 {
            return Ok(json!({"status":"tooManyTabs"}));
        }
        if candidates.is_empty() {
            return Ok(json!({"status":"closed"}));
        }
        let mut fallback = None;
        let mut found: Option<(&str, Value)> = None;
        for id in candidates {
            let Ok(session) = self.attach_target(id).await else {
                return Ok(json!({"status":"loading"}));
            };
            let result = self.eval(&session, script).await;
            self.detach(&session).await;
            let Ok(data) = result else {
                return Ok(json!({"status":"loading"}));
            };
            match data["status"].as_str() {
                Some("mismatch" | "ambiguous" | "challenge") => return Ok(data),
                Some("online") => {
                    if let Some((_, previous)) = &found {
                        if previous["identity"] != data["identity"] {
                            return Ok(json!({"status":"ambiguous"}));
                        }
                    } else {
                        found = Some((id, data));
                    }
                }
                _ if fallback.is_none() => fallback = Some(data),
                _ => {}
            }
        }
        if let Some((id, data)) = found {
            // Keep the creator console as the login target when a separate
            // space supplies the UID. It is still needed after that tab closes.
            if !fallback
                .as_ref()
                .is_some_and(|v: &Value| v["status"] == "needsSpace")
            {
                self.tabs.insert(key.into(), id.to_owned());
            }
            return Ok(data);
        }
        Ok(fallback.unwrap_or_else(|| json!({"status":"unknown"})))
    }
    /// Reuse the selected login target, never a draft or a personal tab.
    pub async fn login(&mut self, key: &str, url: &str) -> Result<()> {
        if let Some(id) = self.tabs.get(key).cloned() {
            let info = self
                .call(None, "Target.getTargetInfo", json!({"targetId":id}))
                .await;
            if let Ok(info) = info {
                let current = info["targetInfo"]["url"].as_str().unwrap_or_default();
                let expected = tauri::Url::parse(url)?;
                if current == "about:blank"
                    || tauri::Url::parse(current).is_ok_and(|u| {
                        login_origin(key, &expected, &u)
                            || (key == "weibo"
                                && u.scheme() == "https"
                                && matches!(u.host_str(), Some("passport.weibo.com")))
                    })
                {
                    self.call(None, "Target.activateTarget", json!({"targetId":id}))
                        .await?;
                    return Ok(());
                }
            }
        }
        self.open(key, url).await
    }
    /// Only focus a tab already owned by this task. A transport timeout is
    /// ambiguous and must not lead to creation of a duplicate draft.
    pub async fn focus(&mut self, key: &str) -> Result<bool> {
        let Some(id) = self.tabs.get(key).cloned() else {
            return Ok(false);
        };
        let targets = self.call(None, "Target.getTargets", json!({})).await?;
        let infos = targets["targetInfos"]
            .as_array()
            .ok_or_else(|| anyhow!("无法核对原页面"))?;
        if !infos
            .iter()
            .any(|t| t["targetId"] == id && t["type"] == "page")
        {
            self.tabs.remove(key);
            return Ok(false);
        }
        self.call(None, "Target.activateTarget", json!({"targetId":id}))
            .await?;
        self.unattended.remove(key);
        Ok(true)
    }
    pub async fn open(&mut self, key: &str, url: &str) -> Result<()> {
        let result = self
            .call(None, "Target.createTarget", json!({"url":url}))
            .await?;
        let id = result["targetId"]
            .as_str()
            .ok_or_else(|| anyhow!("无法打开页面"))?;
        self.tabs.insert(key.into(), id.into());
        Ok(())
    }
    /// Research runs in an off-the-record browser context per task. No
    /// account profile, user-opened tab or previous research login is used.
    pub async fn research_page(&mut self, key: &str, url: &str, create: bool) -> Result<()> {
        if !self.research.contains_key(key) {
            ensure!(create, "原研究页面已关闭");
            let context = self
                .call(
                    None,
                    "Target.createBrowserContext",
                    json!({"disposeOnDetach":true}),
                )
                .await?;
            let id = context["browserContextId"]
                .as_str()
                .ok_or_else(|| anyhow!("无法创建独立研究环境"))?;
            self.research.insert(key.into(), id.into());
        }
        self.work_page(key, url, create).await
    }
    pub async fn finish_research(&mut self, key: &str) -> Result<()> {
        if let Some(context) = self.research.get(key).cloned() {
            self.call(
                None,
                "Target.disposeBrowserContext",
                json!({"browserContextId":context}),
            )
            .await?;
            self.research.remove(key);
            self.tabs.remove(key);
        }
        Ok(())
    }
    pub async fn work_page(&mut self, key: &str, url: &str, create: bool) -> Result<()> {
        if self.tabs.contains_key(key) {
            let targets = self.call(None, "Target.getTargets", json!({})).await?;
            let id = &self.tabs[key];
            if targets["targetInfos"].as_array().is_some_and(|list| {
                list.iter()
                    .any(|t| t["targetId"] == *id && t["type"] == "page")
            }) {
                return Ok(());
            }
            self.tabs.remove(key);
        }
        ensure!(create, "原网页已关闭，请重新打开并核对当前进度");
        let mut target = json!({"url":url,"background":true});
        if let Some(context) = self.research.get(key) {
            target["browserContextId"] = json!(context);
        }
        let result = self.call(None, "Target.createTarget", target).await?;
        if !self.research.contains_key(key) {
            self.unattended.insert(key.into());
        }
        self.tabs.insert(
            key.into(),
            result["targetId"]
                .as_str()
                .ok_or_else(|| anyhow!("无法打开工作页"))?
                .into(),
        );
        Ok(())
    }
    pub async fn finish_read(&mut self, key: &str) {
        if self.unattended.remove(key)
            && let Some(id) = self.tabs.remove(key)
        {
            let _ = self
                .call(None, "Target.closeTarget", json!({"targetId":id}))
                .await;
        }
    }
    pub async fn isolated(&mut self, s: &str, key: &str, script: &str) -> Result<Value> {
        let tree = self.call(Some(s), "Page.getFrameTree", json!({})).await?;
        let frame = tree["frameTree"]["frame"]["id"]
            .as_str()
            .ok_or_else(|| anyhow!("页面正在切换"))?;
        let world = self
            .call(
                Some(s),
                "Page.createIsolatedWorld",
                json!({"frameId":frame,"worldName":format!("loop-{key}")}),
            )
            .await?;
        let context = world["executionContextId"]
            .as_i64()
            .ok_or_else(|| anyhow!("网页上下文不可用"))?;
        let result = self
            .call(
                Some(s),
                "Runtime.evaluate",
                json!({"expression":script,"contextId":context,
            "returnByValue":true,"awaitPromise":true}),
            )
            .await?;
        ensure!(
            result.get("exceptionDetails").is_none(),
            "页面结构已变化，请重新核对"
        );
        Ok(result["result"]["value"].clone())
    }
    pub async fn background(&mut self, url: &str) -> Result<String> {
        let result = self
            .call(
                None,
                "Target.createTarget",
                json!({"url":url,"background":true}),
            )
            .await?;
        let id = result["targetId"]
            .as_str()
            .ok_or_else(|| anyhow!("无法打开检查页"))?;
        let key = format!("background:{id}");
        self.tabs.insert(key.clone(), id.into());
        Ok(key)
    }
    pub async fn close_background(&mut self, key: &str) {
        if key.starts_with("background:")
            && let Some(id) = self.tabs.remove(key)
        {
            let _ = self
                .call(None, "Target.closeTarget", json!({"targetId":id}))
                .await;
        }
    }
    pub async fn attach(&mut self, key: &str) -> Result<String> {
        let id = self
            .tabs
            .get(key)
            .ok_or_else(|| anyhow!("请先从 LOOP 打开相应页面"))?
            .clone();
        self.attach_target(&id).await
    }
    async fn attach_target(&mut self, id: &str) -> Result<String> {
        let r = self
            .call(
                None,
                "Target.attachToTarget",
                json!({"targetId":id,"flatten":true}),
            )
            .await?;
        Ok(r["sessionId"]
            .as_str()
            .ok_or_else(|| anyhow!("页面已关闭"))?
            .into())
    }
    pub async fn detach(&mut self, s: &str) {
        let _ = self
            .call(None, "Target.detachFromTarget", json!({"sessionId":s}))
            .await;
    }
    pub async fn eval(&mut self, s: &str, script: &str) -> Result<Value> {
        let r = self
            .call(
                Some(s),
                "Runtime.evaluate",
                json!({"expression":script,"returnByValue":true,"awaitPromise":true}),
            )
            .await?;
        ensure!(
            r.get("exceptionDetails").is_none(),
            "页面状态已变化，请重新核对"
        );
        Ok(r["result"]["value"].clone())
    }
    pub async fn files(&mut self, s: &str, script: &str, files: &[PathBuf]) -> Result<()> {
        let r = self
            .call(
                Some(s),
                "Runtime.evaluate",
                json!({"expression":script,"awaitPromise":true}),
            )
            .await?;
        let obj = r["result"]["objectId"]
            .as_str()
            .filter(|_| r["result"]["subtype"] == "node")
            .ok_or_else(|| anyhow!("未识别匹配的上传框，请在网页选择图文或视频分区并手动上传"))?;
        self.call(
            Some(s),
            "DOM.setFileInputFiles",
            json!({"objectId":obj,"files":files}),
        )
        .await?;
        Ok(())
    }
}
