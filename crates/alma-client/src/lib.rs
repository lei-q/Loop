//! Client for LOOP's private Alma Server. Independent of Tauri and the business store.
#[cfg(any(test, feature = "test-support"))]
pub mod fixture;
mod runtime;
mod turn;

use anyhow::{Context, Result, ensure};
use reqwest::{Client as Http, Method};
pub use runtime::{Server, locked_version};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
pub use turn::{Reply, Steering, Turn, split_public_summary};

/// Alma's sentinel for "discover the tools for this turn yourself".
pub const AUTO_TOOLS: &str = "__auto__";
/// Alma's sentinel for "discover the skills for this turn yourself".
pub const AUTO_SKILLS: &str = "__auto_skill__";
/// Alma's server clamps this setting to 1..=30 seconds. Keep the full window
/// so a slower helper-model request is not reported as a discovery timeout.
const DISCOVERY_WAIT_SECONDS: u64 = 30;

#[derive(Clone)]
pub struct Client {
    http: Http,
    port: u16,
    mcp_config: Option<Arc<PathBuf>>,
    mcp_config_lock: Arc<Mutex<()>>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct Capabilities {
    pub version: String,
    pub memory: bool,
    pub workspaces: bool,
    pub mcp: bool,
    pub handoff: bool,
    pub skills: bool,
    pub hooks: bool,
}

impl Capabilities {
    pub fn missing(&self) -> Vec<&'static str> {
        [
            (self.memory, "memory"),
            (self.workspaces, "workspaces"),
            (self.mcp, "mcp"),
            (self.handoff, "handoff"),
            (self.skills, "skills"),
            (self.hooks, "hooks"),
        ]
        .into_iter()
        .filter_map(|(ok, name)| (!ok).then_some(name))
        .collect()
    }
}

impl Client {
    /// WebSocket endpoint used by the LOOP handoff listener. The caller keeps
    /// the connection alive while a turn may wait for the user.
    pub fn handoff_ws_url(&self, kind: &str) -> String {
        format!("ws://127.0.0.1:{}/ws/handoff/{kind}", self.port)
    }

    #[cfg(test)]
    fn new(port: u16) -> Result<Self> {
        Self::with_config(port, None)
    }

    pub fn with_mcp_config(port: u16, path: impl Into<PathBuf>) -> Result<Self> {
        Self::with_config(port, Some(path.into()))
    }

    fn with_config(port: u16, mcp_config: Option<PathBuf>) -> Result<Self> {
        // Workspace feature unification can enable reqwest's rustls-no-provider even for loopback.
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
        let http = Http::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(2))
            .timeout(Duration::from_secs(30))
            .build()?;
        Ok(Self {
            http,
            port,
            mcp_config: mcp_config.map(Arc::new),
            mcp_config_lock: Arc::new(Mutex::new(())),
        })
    }

    async fn request(&self, method: Method, path: &str, body: Option<&Value>) -> Result<Value> {
        let mut request = self
            .http
            .request(method, format!("http://127.0.0.1:{}/api/{path}", self.port));
        if let Some(body) = body {
            request = request.json(body);
        }
        let response = request.send().await.context("连接 Alma 服务失败")?;
        let status = response.status();
        let data = response.bytes().await?;
        if !status.is_success() {
            let problem: Value = serde_json::from_slice(&data).unwrap_or_default();
            let message = problem["error"].as_str().unwrap_or("请求失败");
            anyhow::bail!("Alma {path} ({status}): {message}");
        }
        if data.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&data).context("Alma 响应格式无效")
    }

    pub async fn health(&self) -> Result<Value> {
        self.request(Method::GET, "health", None).await
    }

    pub async fn capabilities(&self) -> Result<Capabilities> {
        let health = self.health().await?;
        let settings = self.request(Method::GET, "settings", None).await?;
        let memory = settings["memory"]["enabled"].as_bool().unwrap_or(false)
            && settings["memory"]["autoRetrieve"]
                .as_bool()
                .unwrap_or(false);
        let workspaces = self.request(Method::GET, "workspaces", None).await.is_ok();
        let mcp = self
            .request(Method::GET, "mcp-client/tools", None)
            .await
            .is_ok();
        let handoff =
            self.pending_approvals().await.is_ok() && self.pending_questions().await.is_ok();
        let skills = self.skills().await.is_ok();
        let hooks = self.hooks().await.is_ok();
        Ok(Capabilities {
            version: health["version"].as_str().unwrap_or_default().to_owned(),
            memory,
            workspaces,
            mcp,
            handoff,
            skills,
            hooks,
        })
    }

    async fn configure(&self) -> Result<()> {
        let settings = json!({
            "security": { "autoApproveToolRequests": false },
            "memory": { "enabled": true, "autoRetrieve": true, "autoSummarize": true },
            // 0.4.3172 uses the exact key `zh` (not `zh-CN`) for Simplified Chinese.
            // Only Server::launch configures its own isolated profile. PUT merges settings.
            "general": { "updateSchedule": "manual", "language": "zh" }
        });
        self.request(Method::PUT, "settings", Some(&settings))
            .await?;
        Ok(())
    }

    pub async fn configure_mcp_server(
        &self,
        name: &str,
        command: &str,
        args: &[String],
    ) -> Result<String> {
        self.configure_mcp_server_with_env(name, command, args, &[])
            .await
    }

    pub async fn configure_mcp_server_with_env(
        &self,
        name: &str,
        command: &str,
        args: &[String],
        env: &[(String, String)],
    ) -> Result<String> {
        let env = env
            .iter()
            .map(|(key, value)| (key.clone(), Value::String(value.clone())))
            .collect::<serde_json::Map<_, _>>();
        let config = json!({"command":command,"args":args,"env":env});
        if let Some(path) = &self.mcp_config {
            let _guard = self
                .mcp_config_lock
                .lock()
                .map_err(|_| anyhow::anyhow!("MCP 配置锁已损坏"))?;
            let mut document = read_mcp_config(path)?;
            document["mcpServers"][name] = config;
            write_mcp_config(path, &document)?;
            drop(_guard);
            // A config write alone does not update Alma's in-memory manager. Reconnect only this
            // server; unlike the REST create/update endpoints this does not restart every server.
            let response = self
                .request(
                    Method::POST,
                    &format!("mcp-client/reconnect/{}", urlencoding::encode(name)),
                    Some(&json!({})),
                )
                .await?;
            ensure!(
                response["success"] != false,
                "Alma MCP 服务器 {name} 重连失败: {}",
                response["error"].as_str().unwrap_or("未知错误")
            );
            return Ok(name.to_owned());
        }
        let body = json!({"name":name,"config":config});
        let existing = self.request(Method::GET, "mcp-servers", None).await?;
        let id = existing
            .as_array()
            .and_then(|items| items.iter().find(|item| item["name"] == name))
            .and_then(|item| item["id"].as_str());
        if let Some(id) = id {
            self.request(Method::PUT, &format!("mcp-servers/{id}"), Some(&body))
                .await?;
            self.refresh_mcp().await?;
            return Ok(id.to_owned());
        }
        let created = self
            .request(Method::POST, "mcp-servers", Some(&body))
            .await?;
        self.refresh_mcp().await?;
        Ok(created["id"].as_str().unwrap_or(name).to_owned())
    }

    /// Remove disposable LOOP MCP entries after a turn. The Alma manager is
    /// refreshed on the next turn or process start, while the on-disk config
    /// is kept free of stale per-topic servers immediately.
    pub fn remove_mcp_servers(&self, names: &[String]) -> Result<usize> {
        let Some(path) = &self.mcp_config else {
            return Ok(0);
        };
        let _guard = self
            .mcp_config_lock
            .lock()
            .map_err(|_| anyhow::anyhow!("MCP 配置锁已损坏"))?;
        let mut document = read_mcp_config(path)?;
        let Some(servers) = document["mcpServers"].as_object_mut() else {
            return Ok(0);
        };
        let mut removed = 0;
        for name in names {
            if servers.remove(name).is_some() {
                removed += 1;
            }
        }
        if removed > 0 {
            write_mcp_config(path, &document)?;
        }
        Ok(removed)
    }

    pub async fn refresh_mcp(&self) -> Result<Value> {
        self.request(Method::POST, "mcp-client/refresh", Some(&json!({})))
            .await
    }
    pub async fn mcp_status(&self) -> Result<Value> {
        self.request(Method::GET, "mcp-client/status", None).await
    }
    pub async fn mcp_tools(&self) -> Result<Value> {
        self.request(Method::GET, "mcp-client/tools", None).await
    }

    pub async fn pending_approvals(&self) -> Result<Value> {
        self.request(Method::GET, "handoff/tool-approvals", None)
            .await
    }

    pub async fn pending_questions(&self) -> Result<Value> {
        self.request(Method::GET, "handoff/user-questions", None)
            .await
    }

    pub async fn skills(&self) -> Result<Value> {
        self.request(Method::GET, "skills", None).await
    }

    pub async fn refresh_skills(&self) -> Result<Value> {
        self.request(Method::POST, "skills/refresh", Some(&json!({})))
            .await
    }

    pub async fn skills_path(&self) -> Result<Value> {
        self.request(Method::GET, "skills-path", None).await
    }

    pub async fn skill(&self, id: &str) -> Result<Value> {
        self.request(
            Method::GET,
            &format!("skills/{}", urlencoding::encode(id)),
            None,
        )
        .await
    }

    pub async fn update_skill(
        &self,
        id: &str,
        enabled: Option<bool>,
        sort_order: Option<i64>,
    ) -> Result<Value> {
        let mut body = json!({});
        if let Some(value) = enabled {
            body["enabled"] = json!(value);
        }
        if let Some(value) = sort_order {
            body["sortOrder"] = json!(value);
        }
        self.request(
            Method::PUT,
            &format!("skills/{}", urlencoding::encode(id)),
            Some(&body),
        )
        .await
    }

    pub async fn hooks(&self) -> Result<Value> {
        self.request(Method::GET, "hooks", None).await
    }

    pub async fn hooks_path(&self) -> Result<Value> {
        self.request(Method::GET, "hooks/path", None).await
    }

    pub async fn reload_hooks(&self) -> Result<Value> {
        self.request(Method::POST, "hooks/reload", Some(&json!({})))
            .await
    }

    pub async fn update_hooks(&self, config: &Value) -> Result<Value> {
        self.request(Method::PUT, "hooks", Some(&json!({"config": config})))
            .await
    }

    pub async fn mcp_servers(&self) -> Result<Value> {
        self.request(Method::GET, "mcp-servers", None).await
    }

    pub async fn create_mcp_server(&self, body: &Value) -> Result<Value> {
        self.request(Method::POST, "mcp-servers", Some(body)).await
    }

    pub async fn update_mcp_server(&self, id: &str, body: &Value) -> Result<Value> {
        self.request(Method::PUT, &format!("mcp-servers/{id}"), Some(body))
            .await
    }

    pub async fn install_plugin(&self, source_path: &str, source: &str) -> Result<Value> {
        self.request(
            Method::POST,
            "plugins",
            Some(&json!({"sourcePath": source_path, "source": source})),
        )
        .await
    }

    pub async fn respond_approval(
        &self,
        request_id: &str,
        action: &str,
        reason: Option<&str>,
    ) -> Result<Value> {
        let mut response = json!({"action": action});
        if let Some(reason) = reason.filter(|value| !value.trim().is_empty()) {
            response["reason"] = json!(reason);
        }
        self.request(
            Method::POST,
            "handoff/tool-approvals",
            Some(&json!({
                "requestId": request_id,
                "response": response
            })),
        )
        .await
    }

    pub async fn respond_question(
        &self,
        request_id: &str,
        action: &str,
        answers: Option<&[Value]>,
    ) -> Result<Value> {
        self.request(
            Method::POST,
            "handoff/user-questions",
            Some(&json!({
                "requestId": request_id,
                "response": {"action": action, "answers": answers}
            })),
        )
        .await
    }

    pub async fn create_session_workspace(&self, name: &str) -> Result<String> {
        let workspace = self
            .request(
                Method::POST,
                "workspaces/session",
                Some(&json!({"name": name})),
            )
            .await?;
        workspace["id"]
            .as_str()
            .context("Alma 未返回 workspace ID")
            .map(str::to_owned)
    }

    pub async fn mcp_tool_keys(&self, server: &str) -> Result<Vec<String>> {
        let tools = self.mcp_tools().await?;
        Ok(tools
            .get("tools")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|tool| tool["serverName"] == server)
            .filter_map(|tool| tool["id"].as_str().map(str::to_owned))
            .collect())
    }

    pub async fn wait_mcp_tool(&self, name: &str) -> Result<()> {
        for _ in 0..40 {
            let tools = self.request(Method::GET, "mcp-client/tools", None).await?;
            let found = tools
                .get("tools")
                .and_then(Value::as_array)
                .is_some_and(|list| {
                    list.iter().any(|tool| {
                        tool["id"] == name
                            || tool["name"] == name
                            || tool["name"].as_str().is_some_and(|x| x.ends_with(name))
                    })
                });
            if found {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        anyhow::bail!("Alma MCP tool 未就绪: {name}")
    }

    pub async fn save_provider(&self, provider: &Value) -> Result<()> {
        let id = provider["id"].as_str().context("缺少供应商 ID")?;
        ensure!(
            id.starts_with("loop-") && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'),
            "无效的供应商 ID"
        );
        let providers = self.request(Method::GET, "providers", None).await?;
        let list = providers.as_array().context("Alma 供应商目录格式无效")?;
        if list.iter().any(|entry| entry["id"] == id) {
            self.request(Method::PUT, &format!("providers/{id}"), Some(provider))
                .await?;
        } else {
            self.request(Method::POST, "providers", Some(provider))
                .await?;
        }
        Ok(())
    }

    pub async fn create_thread(
        &self,
        title: &str,
        model: &str,
        workspace_id: Option<&str>,
    ) -> Result<String> {
        let mut body = json!({"title": title, "model": model, "noProject":workspace_id.is_none(), "enableArtifacts":false});
        if let Some(workspace_id) = workspace_id {
            body["workspaceId"] = json!(workspace_id);
        }
        let thread = self.request(Method::POST, "threads", Some(&body)).await?;
        let id = thread["id"].as_str().context("Alma 未返回话题 ID")?;
        self.enable_discovery(id).await?;
        Ok(id.to_owned())
    }

    /// Hand a thread's tool and skill selection to Alma. An empty list is not
    /// "no preference": Alma reads it as "this thread uses no tools", which
    /// leaves only its always-on widget and question tools and turns skill
    /// discovery off.
    pub async fn enable_discovery(&self, id: &str) -> Result<()> {
        self.request(
            Method::PUT,
            &thread_path(id)?,
            Some(&json!({"skillIds": AUTO_SKILLS, "tools": [AUTO_TOOLS]})),
        )
        .await?;
        Ok(())
    }

    /// Give Alma the helper model it needs to choose tools and skills for a
    /// turn, or hand the choice back to its own auto-detection with `None`.
    /// Its 2s default wait gives up before a real model answers, and the
    /// fallback it then uses carries no MCP tools. The settings endpoint
    /// merges partial objects.
    pub async fn set_tool_model(&self, model: Option<&str>) -> Result<()> {
        self.request(
            Method::PUT,
            "settings",
            Some(&json!({
                "toolModel": {"model": model},
                "chat": {"autoSelectWaitSeconds": DISCOVERY_WAIT_SECONDS},
            })),
        )
        .await?;
        Ok(())
    }

    pub async fn import_thread(&self, thread: &Value) -> Result<Value> {
        ensure!(
            thread["id"].as_str().is_some_and(|id| !id.is_empty()),
            "Alma 导入线程缺少 ID"
        );
        ensure!(
            thread["messages"].as_array().is_some(),
            "Alma 导入线程缺少 messages"
        );
        let response = self
            .request(
                Method::POST,
                "data/import",
                Some(&json!({"data":{"threads":[thread]}})),
            )
            .await?;
        let result = response.get("results").cloned().unwrap_or_default();
        ensure!(
            result["threads"]["imported"].is_number() && result["threads"]["skipped"].is_number(),
            "Alma 导入线程回执格式无效: {response}"
        );
        Ok(result)
    }

    pub async fn thread(&self, id: &str) -> Result<Value> {
        self.request(Method::GET, &thread_path(id)?, None).await
    }

    pub async fn memories(&self) -> Result<Value> {
        self.request(Method::GET, "memories", None).await
    }

    pub async fn create_memory(
        &self,
        content: &str,
        thread_id: Option<&str>,
        message_id: Option<&str>,
        metadata: Option<&Value>,
    ) -> Result<Value> {
        ensure!(!content.trim().is_empty(), "Alma memory content 不能为空");
        let mut body = json!({"content":content.trim()});
        if let Some(thread_id) = thread_id {
            body["threadId"] = json!(thread_id);
        }
        if let Some(message_id) = message_id {
            body["messageId"] = json!(message_id);
        }
        if let Some(metadata) = metadata {
            body["metadata"] = metadata.clone();
        }
        self.request(Method::POST, "memories", Some(&body)).await
    }

    pub async fn memory(&self, id: &str) -> Result<Value> {
        ensure!(!id.trim().is_empty(), "Alma memory ID 不能为空");
        self.request(
            Method::GET,
            &format!("memories/{}", urlencoding::encode(id)),
            None,
        )
        .await
    }

    pub async fn upload_attachment_file(
        &self,
        filename: &str,
        mime_type: &str,
        bytes: &[u8],
    ) -> Result<Value> {
        ensure!(!filename.trim().is_empty(), "附件文件名不能为空");
        ensure!(!bytes.is_empty(), "附件内容不能为空");
        let response = self
            .http
            .post(format!(
                "http://127.0.0.1:{}/api/attachments/file",
                self.port
            ))
            .header("content-type", mime_type)
            .header("x-alma-filename", urlencoding::encode(filename).to_string())
            .body(bytes.to_vec())
            .send()
            .await
            .context("上传 Alma 附件失败")?;
        let status = response.status();
        let data = response.bytes().await?;
        ensure!(
            status.is_success(),
            "Alma 附件上传失败 ({status}): {}",
            String::from_utf8_lossy(&data)
        );
        serde_json::from_slice(&data).context("Alma 附件上传回执格式无效")
    }

    pub async fn task_status(&self, task_id: &str) -> Result<Value> {
        ensure!(!task_id.trim().is_empty(), "Alma Task ID 不能为空");
        self.request(
            Method::GET,
            &format!("agents/tasks/{}", urlencoding::encode(task_id)),
            None,
        )
        .await
    }

    pub async fn resume_task(&self, task_id: &str, prompt: Option<&str>) -> Result<Value> {
        ensure!(!task_id.trim().is_empty(), "Alma Task ID 不能为空");
        let body = prompt.map(|text| json!({"prompt":text}));
        self.request(
            Method::POST,
            &format!("agents/tasks/{}/resume", urlencoding::encode(task_id)),
            body.as_ref(),
        )
        .await
    }

    pub async fn stop_task(&self, task_id: &str) -> Result<Value> {
        ensure!(!task_id.trim().is_empty(), "Alma Task ID 不能为空");
        self.request(
            Method::POST,
            &format!("subagents/{}/stop", urlencoding::encode(task_id)),
            Some(&json!({})),
        )
        .await
    }

    pub async fn run_status(&self, id: &str) -> Result<Value> {
        self.request(
            Method::GET,
            &format!("{}/run-status", thread_path(id)?),
            None,
        )
        .await
    }

    pub async fn set_model(&self, id: &str, model: &str) -> Result<()> {
        self.request(
            Method::PUT,
            &thread_path(id)?,
            Some(&json!({"model":model})),
        )
        .await?;
        Ok(())
    }

    pub async fn configure_thread(
        &self,
        id: &str,
        skill_ids: &[String],
        tools: &[String],
    ) -> Result<()> {
        self.request(
            Method::PUT,
            &thread_path(id)?,
            Some(&json!({"skillIds":skill_ids,"tools":tools})),
        )
        .await?;
        Ok(())
    }

    pub async fn remove_provider(&self, id: &str) -> Result<()> {
        ensure!(
            id.starts_with("loop-") && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'),
            "无效的供应商 ID"
        );
        self.request(Method::DELETE, &format!("providers/{id}"), None)
            .await?;
        Ok(())
    }

    /// Only call before handing out the first client for a private profile. Gateway
    /// ids are `loop-` plus 32 lowercase hex digits; other LOOP providers persist.
    pub async fn prune_temporary_providers(&self) -> Result<()> {
        let providers = self.request(Method::GET, "providers", None).await?;
        let providers = providers.as_array().context("Alma 供应商目录格式无效")?;
        let settings = self.request(Method::GET, "settings", None).await?;
        if let Some((id, _)) = settings["toolModel"]["model"]
            .as_str()
            .and_then(|s| s.split_once(':'))
            && temporary_provider_id(id)
            // Old cleanup could remove the provider but leave the setting behind.
            && providers.iter().find(|p| p["id"] == id).is_none_or(temporary_gateway)
        {
            self.set_tool_model(None).await?;
        }
        for provider in providers.iter().filter(|p| temporary_gateway(p)) {
            if let Some(id) = provider["id"]
                .as_str()
                .filter(|id| temporary_provider_id(id))
            {
                self.remove_provider(id).await?;
            }
        }
        Ok(())
    }

    pub async fn delete_thread(&self, id: &str) -> Result<()> {
        self.request(Method::DELETE, &thread_path(id)?, None)
            .await?;
        Ok(())
    }
}

fn temporary_gateway(provider: &Value) -> bool {
    provider["name"] == "LOOP"
        && provider["type"] == "custom"
        && provider["baseURL"]
            .as_str()
            .and_then(|url| url.strip_prefix("http://127.0.0.1:"))
            .and_then(|tail| tail.strip_suffix("/v1"))
            .is_some_and(|port| port.parse::<u16>().is_ok())
}

fn temporary_provider_id(id: &str) -> bool {
    id.strip_prefix("loop-").is_some_and(|nonce| {
        nonce.len() == 32
            && nonce
                .bytes()
                .all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
    })
}

fn read_mcp_config(path: &Path) -> Result<Value> {
    if !path.exists() {
        return Ok(json!({"mcpServers": {}}));
    }
    let bytes =
        fs::read(path).with_context(|| format!("读取 Alma MCP 配置失败: {}", path.display()))?;
    let mut value: Value = serde_json::from_slice(&bytes)
        .with_context(|| format!("Alma MCP 配置不是有效 JSON: {}", path.display()))?;
    if !value["mcpServers"].is_object() {
        value["mcpServers"] = json!({});
    }
    Ok(value)
}

fn write_mcp_config(path: &Path, value: &Value) -> Result<bool> {
    let bytes = serde_json::to_vec_pretty(value)?;
    if fs::read(path).ok().as_deref() == Some(bytes.as_slice()) {
        #[cfg(unix)]
        if path.exists() {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
        }
        return Ok(false);
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.loop-tmp");
    fs::write(&tmp, &bytes)?;
    fs::rename(&tmp, path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(true)
}

pub(crate) fn prune_thread_scoped_loop_servers(document: &mut Value) -> usize {
    let Some(servers) = document["mcpServers"].as_object_mut() else {
        return 0;
    };
    let before = servers.len();
    servers.retain(|name, _| {
        !(name.starts_with("loop-domain-thr_")
            || name.starts_with("loop-android-thr_")
            || name.starts_with("loop-computer-"))
    });
    before - servers.len()
}

pub(crate) fn prune_mcp_config(path: &Path) -> Result<usize> {
    let mut document = read_mcp_config(path)?;
    let removed = prune_thread_scoped_loop_servers(&mut document);
    if removed > 0 {
        write_mcp_config(path, &document)?;
    }
    Ok(removed)
}

#[cfg(test)]
mod mcp_config_tests {
    use super::*;

    #[test]
    fn prunes_only_loop_thread_servers() {
        let mut document = json!({"mcpServers": {
            "loop-domain-thr_abc": {"command":"loopd"},
            "loop-android-thr_abc": {"command":"loopd"},
            "loop-computer-thread": {"command":"loopd"},
            "loop-browser-owner": {"command":"loopd"},
            "user-server": {"command":"node"}
        }});
        assert_eq!(prune_thread_scoped_loop_servers(&mut document), 3);
        assert!(document["mcpServers"]["loop-browser-owner"].is_object());
        assert!(document["mcpServers"]["user-server"].is_object());
    }

    #[test]
    fn writes_mcp_config_atomically_and_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".config/alma/mcp.json");
        let document = json!({"mcpServers":{"loop-domain-thr_abc":{"command":"loopd"}}});
        assert!(write_mcp_config(&path, &document).unwrap());
        assert!(!write_mcp_config(&path, &document).unwrap());
        assert_eq!(read_mcp_config(&path).unwrap(), document);
    }
}

#[cfg(test)]
mod task_recovery_tests {
    use super::*;

    #[tokio::test]
    async fn task_recovery_rejects_empty_ids_before_network_calls() {
        let client = Client::new(1).unwrap();
        assert!(client.task_status("").await.is_err());
        assert!(client.resume_task("", None).await.is_err());
        assert!(client.stop_task("").await.is_err());
    }
}

#[cfg(test)]
mod discovery_settings_tests {
    use super::DISCOVERY_WAIT_SECONDS;

    #[test]
    fn keeps_the_server_supported_discovery_window() {
        // Alma clamps chat.autoSelectWaitSeconds to 30 seconds. Keeping the
        // client setting at that ceiling prevents slow helper calls from being
        // reported as a tool-analysis timeout at the old 10-second default.
        assert_eq!(DISCOVERY_WAIT_SECONDS, 30);
    }
}

fn thread_path(id: &str) -> Result<String> {
    ensure!(!id.is_empty() && !matches!(id, "." | ".."), "无效的话题 ID");
    Ok(format!("threads/{}", urlencoding::encode(id)))
}
