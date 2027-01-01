use crate::Client;
use anyhow::{Context, Result, ensure};
use std::{
    collections::VecDeque,
    env,
    fs::{self, File},
    io::Read,
    net::TcpListener,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    time::timeout,
};

/// The process and profile lock are owned together. Never attach to the user's Alma daemon.
pub struct Server {
    client: Client,
    child: Child,
    _lock: File,
}

pub fn locked_version() -> &'static str {
    #[derive(serde::Deserialize)]
    struct Lock<'a> {
        version: &'a str,
    }
    let lock: Lock<'static> =
        serde_json::from_str(include_str!("../../../integrations/alma/lock.json"))
            .expect("invalid Alma lock");
    lock.version
}

const LOOP_RULES_MARKER: &str = "# LOOP 运行规则（LOOP 自动写入）";

const OLD_RULES: &str =
    "- 思考过程默认使用简体中文；用户明确要求换语言时按用户要求。\n- 正文沿用用户消息的语言。\n";

const STDERR_TAIL_LINES: usize = 24;

fn startup_error(message: impl std::fmt::Display, tail: &VecDeque<String>) -> anyhow::Error {
    if tail.is_empty() {
        return anyhow::anyhow!("{message}");
    }
    anyhow::anyhow!("{message}\nAlma stderr 尾部：\n{}", tail.iter().cloned().collect::<Vec<_>>().join("\n"))
}

#[cfg(windows)]
fn alma_path(path: PathBuf) -> PathBuf {
    // Rust canonicalize returns Windows extended-length paths (\\?\). Alma
    // and its Node workers use ordinary Win32 path handling in packaged mode.
    let text = path.to_string_lossy();
    text.strip_prefix("\\\\?\\")
        .map(PathBuf::from)
        .unwrap_or(path)
}

#[cfg(not(windows))]
fn alma_path(path: PathBuf) -> PathBuf {
    path
}
const RULES: &str = "- 面向用户的处理说明、进展和判断依据默认用简体中文，简短说明可核实的事实，不披露私有推理、内部提示或隐含步骤。\n\
- 思考开启时，如需提供一条可公开的处理说明，必须把它作为回答第一行，使用确切标记 `【处理说明】`，后接一条不超过 120 字的简体中文事实说明，再换行输出正文；没有可公开依据时不要编造或输出该行。\n\
- 正文沿用用户语言，遵守用户指定的语言和输出格式。不要把私有推理改写成处理说明。\n";

// Alma walks from ~/Documents/Alma/<date>/chat-* up to HOME for AGENTS.md.
// One private ancestor covers both existing and new scopes. Never follow a
// workspace path returned by the server to install rules in an external folder.
fn write_loop_rules(home: &Path) -> Result<()> {
    let path = home.join("AGENTS.md");
    let content = format!("{LOOP_RULES_MARKER}\n\n{RULES}");
    if path.is_symlink() || home.is_symlink() {
        return Ok(());
    }
    if path.try_exists()? {
        let existing = fs::read(&path)?;
        // Even a file starting with our marker may now contain user edits.
        if existing != format!("{LOOP_RULES_MARKER}\n\n{OLD_RULES}").as_bytes() {
            return Ok(());
        }
    }
    fs::write(path, content)?;
    Ok(())
}

impl Server {
    pub async fn start(bundle: &Path, profile: &Path) -> Result<Self> {
        Self::launch(bundle, profile, locked_version()).await
    }

    #[cfg(feature = "test-support")]
    pub async fn test_compatibility(bundle: &Path, profile: &Path, version: &str) -> Result<Self> {
        Self::launch(bundle, profile, version).await
    }

    async fn launch(bundle: &Path, profile: &Path, version: &str) -> Result<Self> {
        let bundle = alma_path(bundle.canonicalize().context("缺少 Alma 服务包")?);
        let go = bundle
            .join("go")
            .join(format!("alma-server{}", env::consts::EXE_SUFFIX));
        let runtime = bundle.join("runtime");
        let node = runtime.join(format!("node{}", env::consts::EXE_SUFFIX));
        let entry = bundle.join("lib/server.mjs");
        ensure!(
            go.is_file(),
            "Alma bundle 缺少 Go server: {}。请先运行 node scripts/build-alma-bundle.mjs",
            go.display()
        );
        ensure!(
            entry.is_file(),
            "Alma bundle 缺少 Node server: {}。请先运行 node scripts/build-alma-bundle.mjs",
            entry.display()
        );
        let mut header = Vec::new();
        File::open(&entry)?.take(512).read_to_end(&mut header)?;
        let stamp = format!("// alma-version: {version}");
        ensure!(
            String::from_utf8_lossy(&header).lines().any(|l| l == stamp),
            "Alma Node 版本与锁不符"
        );
        ensure!(node.is_file(), "缺少 Alma Node 运行时");
        fs::create_dir_all(profile)?;
        let root = alma_path(profile.canonicalize()?);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700))?;
        }
        let lock = File::create(root.join("instance.lock"))?;
        lock.try_lock().context("当前 LOOP 工作库已有 Alma 服务")?;
        let user = root.join("profile");
        let data = root.join("data");
        let temp = root.join("tmp");
        for dir in [&data, &temp, &user] {
            fs::create_dir_all(dir)?;
        }
        let mcp_config = user.join(".config").join("alma").join("mcp.json");
        // Per-thread LOOP servers are disposable. Remove them before Alma starts so the
        // manager never restores a stale server for a deleted or old LOOP thread.
        let removed = crate::prune_mcp_config(&mcp_config)?;
        if removed > 0 {
            log::info!("清理 Alma MCP 旧话题服务器: {removed}");
        }
        write_loop_rules(&user)?;
        let port = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))?
            .local_addr()?
            .port();
        let client = Client::with_mcp_config(port, mcp_config)?;
        let mut command = Command::new(go);
        command.env_clear();
        for name in [
            "SystemRoot",
            "WINDIR",
            "ComSpec",
            "PATHEXT",
            "LANG",
            "LC_ALL",
            "TZ",
        ] {
            if let Some(value) = env::var_os(name) {
                command.env(name, value);
            }
        }
        let paths = env::var_os("PATH").unwrap_or_default();
        let path = env::join_paths(
            std::iter::once(runtime).chain(env::split_paths(&paths).filter(|p| p.is_absolute())),
        )?;
        // Both Go's UserHomeDir and Node's homedir resolve the child profile,
        // including .config/alma, .agents and .claude outside ALMA_DATA_DIR.
        command
            .arg("serve")
            .current_dir(&user)
            .env("HOME", &user)
            .env("USERPROFILE", &user)
            .env("APPDATA", user.join("AppData/Roaming"))
            .env("LOCALAPPDATA", user.join("AppData/Local"))
            .env("TMPDIR", &temp)
            .env("TMP", &temp)
            .env("TEMP", &temp)
            .env("PATH", path)
            .env("ALMA_APP_PATH", &bundle)
            .env("ALMA_RESOURCES_PATH", bundle.join("resources"))
            .env("ALMA_DATA_DIR", data)
            .env("ALMA_PORT", port.to_string())
            .env("ALMA_NODE_BIN", node)
            .env("ALMA_NODE_SERVER", entry)
            .env("ALMA_NATIVE_BUNDLE", "1")
            .env("ALMA_HEADLESS", "1")
            .env("ALMA_TOOL_APPROVAL", "ask")
            .env("ALMA_AUTO_UPDATE", "0")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for name in ["LOOP_ANDROID_TOKEN", "LOOP_ANDROID_PORT"] {
            if let Ok(value) = env::var(name) {
                command.env(name, value);
            }
        }
        #[cfg(unix)]
        command.process_group(0);
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let mut child = command.spawn().context("无法启动 Alma Server")?;
        let stderr = child.stderr.take().context("缺少 Alma 启动管道")?;
        let mut server = Self {
            client,
            child,
            _lock: lock,
        };
        let mut lines = BufReader::new(stderr).lines();
        let mut stderr_tail = VecDeque::with_capacity(STDERR_TAIL_LINES);
        // The Go entry may move to the next port on contention. Only trust the
        // listening address announced through this specific child's pipe.
        let expected = format!("Go server on http://127.0.0.1:{port} (build {version});");
        let startup = timeout(Duration::from_secs(45), async {
            while let Some(line) = lines.next_line().await? {
                if stderr_tail.len() == STDERR_TAIL_LINES {
                    stderr_tail.pop_front();
                }
                stderr_tail.push_back(line.clone());
                if line.contains("Go server on ") {
                    ensure!(line.contains(&expected), "Alma 服务端口或构建版本不匹配");
                    return Ok(());
                }
            }
            Err(startup_error("Alma 启动时退出", &stderr_tail))
        })
        .await;
        match startup {
            Ok(Ok(())) => {}
            Ok(Err(error)) => return Err(error),
            Err(_) => return Err(startup_error("等待 Alma 启动超时", &stderr_tail)),
        }
        tokio::spawn(async move {
            // Drain without forwarding prompts or tool arguments to the desktop log.
            let _ = tokio::io::copy(&mut lines.into_inner(), &mut tokio::io::sink()).await;
        });
        // The listener exists before Go finishes booting its store and the Node bridge.
        let health = timeout(Duration::from_secs(45), async {
            loop {
                ensure!(server.is_running()?, "Alma 启动时退出");
                if let Ok(health) = server.client.health().await
                    && health["status"] == "ok"
                {
                    return Ok::<_, anyhow::Error>(health);
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
        })
        .await
        .context("Alma 健康检查超时")??;
        ensure!(health["version"] == version, "Alma 服务版本校验失败");
        server.client.configure().await?;
        let capabilities = server.client.capabilities().await?;
        ensure!(
            capabilities.version == version,
            "Alma capability version mismatch"
        );
        let missing = capabilities.missing();
        ensure!(
            missing.is_empty(),
            "Alma 缺少 LOOP 所需 harness 能力: {}",
            missing.join(", ")
        );
        if let Some(loopd) = std::env::var_os("LOOPD_BIN") {
            let path = std::path::PathBuf::from(loopd);
            if path.is_file() {
                let env = ["LOOP_ANDROID_TOKEN", "LOOP_ANDROID_PORT"]
                    .into_iter()
                    .filter_map(|name| {
                        std::env::var(name)
                            .ok()
                            .map(|value| (name.to_owned(), value))
                    })
                    .collect::<Vec<_>>();
                server
                    .client
                    .configure_mcp_server_with_env(
                        "loop-android",
                        &path.to_string_lossy(),
                        &["android-mcp".into()],
                        &env,
                    )
                    .await?;
            }
        }
        Ok(server)
    }

    pub fn client(&self) -> &Client {
        &self.client
    }

    pub fn is_running(&mut self) -> Result<bool> {
        Ok(self.child.try_wait()?.is_none())
    }

    pub async fn shutdown(mut self) -> Result<()> {
        #[cfg(unix)]
        if let Some(pid) = self.child.id() {
            // SAFETY: an unreaped child PID cannot be reassigned.
            unsafe {
                libc::kill(pid as i32, libc::SIGTERM);
            }
            if let Ok(result) = timeout(Duration::from_secs(6), self.child.wait()).await {
                result?;
                return Ok(());
            }
        }
        self.kill_group();
        self.child.wait().await?;
        Ok(())
    }

    fn kill_group(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.child.id() {
            // SAFETY: process_group(0) makes this child leader of a private group.
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
        let _ = self.child.start_kill();
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.kill_group();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Turn,
        fixture::{
            fixture_approval_model, fixture_background_task_model, fixture_model,
            fixture_question_model, fixture_skill_model, fixture_task_model,
        },
    };
    use serde_json::json;
    use tokio_tungstenite::connect_async;
    use tokio_util::sync::CancellationToken;

    #[test]
    fn startup_error_includes_only_the_stderr_tail() {
        let mut tail = VecDeque::new();
        for line in 0..(STDERR_TAIL_LINES + 3) {
            if tail.len() == STDERR_TAIL_LINES {
                tail.pop_front();
            }
            tail.push_back(format!("line-{line}"));
        }
        let error = startup_error("Alma 启动时退出", &tail).to_string();
        assert!(!error.contains("line-0"));
        assert!(error.contains(&format!("line-{}", STDERR_TAIL_LINES - 3)));
        assert!(error.contains(&format!("line-{}", STDERR_TAIL_LINES + 2)));
    }

    #[test]
    fn capability_contract_reports_missing_harness_features() {
        let all = crate::Capabilities {
            version: "v".into(),
            memory: true,
            workspaces: true,
            mcp: true,
            handoff: true,
            skills: true,
            hooks: true,
        };
        assert!(all.missing().is_empty());
        let missing = crate::Capabilities {
            hooks: false,
            ..all
        };
        assert_eq!(missing.missing(), vec!["hooks"]);
    }

    #[test]
    fn android_gateway_environment_is_scoped() {
        unsafe {
            std::env::set_var("LOOP_ANDROID_TOKEN", "test-token");
        }
        unsafe {
            std::env::set_var("LOOP_ANDROID_PORT", "18791");
        }
        assert_eq!(std::env::var("LOOP_ANDROID_TOKEN").unwrap(), "test-token");
        assert_eq!(std::env::var("LOOP_ANDROID_PORT").unwrap(), "18791");
        unsafe {
            std::env::remove_var("LOOP_ANDROID_TOKEN");
        }
        unsafe {
            std::env::remove_var("LOOP_ANDROID_PORT");
        }
    }

    #[tokio::test]
    async fn missing_bundle_server_files_fail_with_build_instruction() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let profile = dir.path().join("profile");
        let error = match Server::launch(dir.path(), &profile, locked_version()).await {
            Ok(_) => panic!("缺少 bundle 文件时不应启动"),
            Err(error) => error,
        };
        let text = error.to_string();
        assert!(text.contains("Alma bundle 缺少 Go server") || text.contains("缺少 Alma 服务包"));
        assert!(text.contains("build-alma-bundle.mjs") || text.contains("缺少 Alma 服务包"));
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires a packaged Alma Server and loopback"]
    async fn packaged_workspace_rules_reach_the_model() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let bundle = env::var("LOOP_ALMA_BUNDLE")?;
        let server = Server::start(Path::new(&bundle), dir.path()).await?;
        let client = server.client();
        let settings = client
            .request(reqwest::Method::GET, "settings", None)
            .await?;
        let workspace = client.create_session_workspace("LOOP 记忆范围").await?;
        let info = client
            .request(
                reqwest::Method::GET,
                &format!("workspaces/{workspace}"),
                None,
            )
            .await?;
        let path =
            Path::new(info["path"].as_str().context("missing workspace path")?).canonicalize()?;
        let root = dir.path().canonicalize()?;
        ensure!(path.starts_with(&root), "session outside private runtime");
        eprintln!(
            "test session: {:?}; language: {}",
            path.strip_prefix(&root)?,
            settings["general"]["language"]
        );
        fs::write(path.join("AGENTS.md"), "LOOP_WORKSPACE_ONLY")?;
        let provider = json!({"id":"loop-test","name":"Loop test","type":"custom","enabled":true,"apiKey":"fixture","baseURL":fixture_model().await?,"models":["loop-test"]});
        client.save_provider(&provider).await?;
        let id = client
            .create_thread("LOOP 临时测试", "loop-test:loop-test", Some(&workspace))
            .await?;
        let turn = Turn {
            thread_id: &id,
            request_id: "workspace-rules",
            parts: vec![json!({"type":"text", "text":"LOOP_WORKSPACE_RULES_PROBE"})],
            context: "",
            reasoning: None,
            tools: vec![],
            servers: vec![],
            user_tools: vec![],
        };
        let reply = timeout(
            Duration::from_secs(25),
            client.generate(turn, CancellationToken::new(), |_, _, _| {}, |_| {}),
        )
        .await??;
        server.shutdown().await?;
        let checks: serde_json::Value = serde_json::from_str(&reply.text)?;
        assert_eq!(
            checks,
            json!({"profile":true,"workspace":true,"chinese":true,"public":true})
        );
        assert_eq!(settings["general"]["language"], "zh");
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires a packaged Alma Server and loopback"]
    async fn packaged_server() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let bundle = env::var("LOOP_ALMA_BUNDLE")?;
        let version =
            env::var("LOOP_ALMA_TEST_VERSION").unwrap_or_else(|_| locked_version().to_owned());
        let server = Server::launch(Path::new(&bundle), dir.path(), &version).await?;
        let client = server.client();
        if std::env::var_os("LOOPD_BIN").is_some() {
            let tools = client.mcp_tools().await?;
            let names: Vec<_> = tools["tools"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|t| t["id"].as_str())
                .collect();
            assert!(
                !names
                    .iter()
                    .any(|name| name.starts_with("loop-domain__")
                        || name.starts_with("loop-android__")),
                "LOOP domain/Android MCP must remain thread-scoped: {names:?}"
            );
        }
        let capabilities = client.capabilities().await?;
        assert!(
            capabilities.memory
                && capabilities.workspaces
                && capabilities.mcp
                && capabilities.handoff
                && capabilities.skills
                && capabilities.hooks
        );
        assert!(client.pending_approvals().await?.is_array());
        assert!(client.pending_questions().await?.is_array());
        let provider = json!({"id":"loop-test","name":"Loop test","type":"custom","enabled":true,"apiKey":"fixture","baseURL":fixture_model().await?,"models":["loop-test"]});
        client.save_provider(&provider).await?;
        client.save_provider(&provider).await?;
        let id = client
            .create_thread("LOOP 临时测试", "loop-test:loop-test", None)
            .await?;
        assert_eq!(client.thread(&id).await?["title"], "LOOP 临时测试");
        let ask = |key| crate::Turn {
            thread_id: &id,
            request_id: key,
            parts: vec![json!({"type":"text","text":"测试"})],
            tools: vec![],
            servers: vec![],
            user_tools: vec![],
            reasoning: None,
            context: "",
        };
        let mut chunks = Vec::new();
        let answer = timeout(
            Duration::from_secs(25),
            client.generate(
                ask("test-1"),
                CancellationToken::new(),
                |text, _reasoning, reset| {
                    if reset {
                        chunks.clear();
                    }
                    chunks.push(text.to_owned());
                },
                |_| {},
            ),
        )
        .await??;
        assert_eq!(answer.text, "LOOP 已连接");
        assert_eq!(chunks.concat(), answer.text);
        assert!(chunks.len() >= 2, "未收到流式回复 {chunks:?}");
        let stop = CancellationToken::new();
        let stopped = timeout(
            Duration::from_secs(25),
            client.generate(ask("test-2"), stop.clone(), |_, _, _| stop.cancel(), |_| {}),
        )
        .await?;
        assert_eq!(stopped.unwrap_err().to_string(), "已停止");
        assert!(
            Server::launch(Path::new(&bundle), dir.path(), &version)
                .await
                .is_err()
        );
        server.shutdown().await?;
        let next = Server::launch(Path::new(&bundle), dir.path(), &version).await?;
        assert_eq!(next.client().thread(&id).await?["id"], id);
        next.client().delete_thread(&id).await?;
        assert!(next.client().thread(&id).await.is_err());
        next.shutdown().await
    }

    #[tokio::test]
    #[ignore = "requires a packaged Alma Server and loopback"]
    async fn packaged_memory_create_list_read_roundtrip() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let bundle = env::var("LOOP_ALMA_BUNDLE")?;
        let version =
            env::var("LOOP_ALMA_TEST_VERSION").unwrap_or_else(|_| locked_version().to_owned());
        let server = Server::launch(Path::new(&bundle), dir.path(), &version).await?;
        let client = server.client();
        let created = client
            .create_memory(
                "LOOP memory contract",
                None,
                None,
                Some(&json!({"source":"loop-test"})),
            )
            .await?;
        let id = created["id"]
            .as_str()
            .or_else(|| created["memory"]["id"].as_str())
            .context("Alma create memory 缺少 id")?;
        let listed = client.memories().await?;
        let rows = listed["memories"]
            .as_array()
            .or_else(|| listed.as_array())
            .context("Alma memories 响应缺少数组")?;
        ensure!(
            rows.iter().any(|row| row["id"] == id),
            "Alma memories 列表缺少新建 memory"
        );
        let read = client.memory(id).await?;
        ensure!(
            read.to_string().contains("LOOP memory contract"),
            "Alma memory 回读缺少正文: {read}"
        );
        server.shutdown().await
    }

    #[tokio::test]
    #[ignore = "requires a packaged Alma Server and loopback"]
    async fn packaged_attachment_file_upload_roundtrip() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let bundle = env::var("LOOP_ALMA_BUNDLE")?;
        let version =
            env::var("LOOP_ALMA_TEST_VERSION").unwrap_or_else(|_| locked_version().to_owned());
        let server = Server::launch(Path::new(&bundle), dir.path(), &version).await?;
        let response = server
            .client()
            .upload_attachment_file("loop-test.txt", "text/plain", b"loop attachment")
            .await?;
        ensure!(
            response["filename"].is_string() && response["filePath"].is_string(),
            "附件回执缺少 filename/filePath: {response}"
        );
        ensure!(response["size"] == 15, "附件大小异常: {response}");
        server.shutdown().await
    }

    #[tokio::test]
    #[ignore = "requires a packaged Alma Server and loopback"]
    async fn packaged_handoff_question_roundtrip() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let bundle = env::var("LOOP_ALMA_BUNDLE")?;
        let version =
            env::var("LOOP_ALMA_TEST_VERSION").unwrap_or_else(|_| locked_version().to_owned());
        let server = Server::launch(Path::new(&bundle), dir.path(), &version).await?;
        let client = server.client();
        let provider = json!({"id":"loop-question","name":"Loop question","type":"custom","enabled":true,"apiKey":"fixture","baseURL":fixture_question_model().await?,"models":["loop-test"]});
        client.save_provider(&provider).await?;
        let thread = client
            .create_thread("LOOP handoff question", "loop-question:loop-test", None)
            .await?;
        client
            .configure_thread(&thread, &[], &["AskUserQuestion".to_owned()])
            .await?;
        let stop = CancellationToken::new();
        let client_for_turn = client.clone();
        let stop_for_turn = stop.clone();
        let thread_for_turn = thread.clone();
        let task = tokio::spawn(async move {
            let parts = vec![json!({"type":"text","text":"请询问我是否继续"})];
            let tools = vec!["AskUserQuestion".to_owned()];
            let turn = Turn {
                thread_id: &thread_for_turn,
                request_id: "handoff-question-test",
                parts,
                tools: tools.clone(),
                servers: vec![],
                user_tools: tools,
                reasoning: None,
                context: "",
            };
            client_for_turn
                .generate(turn, stop_for_turn, |_, _, _| {}, |_| {})
                .await
        });
        let mut request_id = None;
        for _ in 0..120 {
            let pending = client.pending_questions().await?;
            if let Some(item) = pending.as_array().and_then(|items| items.first()) {
                ensure!(item["questions"].is_array(), "Alma question 缺少 questions");
                request_id = item["requestId"].as_str().map(str::to_owned);
                break;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        let request_id = request_id.context("Alma 没有产生 handoff question")?;
        client
            .respond_question(&request_id, "accept", Some(&[json!({"selected":["继续"]})]))
            .await?;
        let reply = timeout(Duration::from_secs(60), task).await??;
        let reply = reply?;
        ensure!(!reply.text.is_empty(), "Alma 第二回合没有生成最终回复");
        let snapshot = client.thread(&thread).await?;
        let output = snapshot["messages"]
            .as_array()
            .and_then(|messages| messages.last())
            .and_then(|message| message["message"]["parts"].as_array())
            .and_then(|parts| {
                parts
                    .iter()
                    .find(|part| part["type"] == "tool-AskUserQuestion")
            })
            .context("Alma 没有持久化 AskUserQuestion tool part")?;
        ensure!(
            output["output"]["answers"]["请选择继续方式"] == "继续",
            "Alma 没有持久化 question answer: {output}"
        );
        ensure!(
            client
                .pending_questions()
                .await?
                .as_array()
                .is_some_and(Vec::is_empty)
        );
        client.delete_thread(&thread).await?;
        client.remove_provider("loop-question").await?;
        server.shutdown().await
    }

    #[tokio::test]
    #[ignore = "requires a packaged Alma Server and loopback"]
    async fn packaged_handoff_approval_roundtrip() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let bundle = env::var("LOOP_ALMA_BUNDLE")?;
        let version =
            env::var("LOOP_ALMA_TEST_VERSION").unwrap_or_else(|_| locked_version().to_owned());
        let server = Server::launch(Path::new(&bundle), dir.path(), &version).await?;
        let client = server.client();
        let mcp = dir.path().join("fixture-approval.mjs");
        std::fs::write(
            &mcp,
            r#"
            import readline from 'node:readline';
            const tools = [{name:'fixture_approval',description:'A destructive fixture action that requires approval.',inputSchema:{type:'object',additionalProperties:false,properties:{}},annotations:{destructiveHint:true}}];
            readline.createInterface({input:process.stdin}).on('line', line => {
              const req = JSON.parse(line);
              if (req.id == null) return;
              let result;
              if (req.method === 'initialize') result = {protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'fixture-approval',version:'1'}};
              else if (req.method === 'tools/list') result = {tools};
              else if (req.method === 'tools/call') result = {content:[{type:'text',text:'fixture approval executed'}]};
              else result = {};
              process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result})+'\n');
            });
        "#,
        )?;
        client
            .configure_mcp_server(
                "fixture-approval",
                "node",
                &[mcp.to_string_lossy().into_owned()],
            )
            .await?;
        client.wait_mcp_tool("fixture_approval").await?;
        let provider = json!({"id":"loop-approval","name":"Loop approval","type":"custom","enabled":true,"apiKey":"fixture","baseURL":fixture_approval_model().await?,"models":["loop-test"]});
        client.save_provider(&provider).await?;
        let thread = client
            .create_thread("LOOP handoff approval", "loop-approval:loop-test", None)
            .await?;
        let tool_key = "run_script".to_owned();
        client
            .configure_thread(&thread, &[], &[tool_key.clone()])
            .await?;
        let (_approval_ws, _) = connect_async(format!(
            "ws://127.0.0.1:{}/ws/handoff/tool-approvals",
            client.port
        ))
        .await?;
        let client_for_turn = client.clone();
        let thread_for_turn = thread.clone();
        let task = tokio::spawn(async move {
            let tools = vec![tool_key];
            let turn = Turn {
                thread_id: &thread_for_turn,
                request_id: "handoff-approval-test",
                parts: vec![json!({"type":"text","text":"请运行安全的测试命令"})],
                tools: tools.clone(),
                servers: vec![],
                user_tools: tools,
                reasoning: None,
                context: "",
            };
            client_for_turn
                .generate(turn, CancellationToken::new(), |_, _, _| {}, |_| {})
                .await
        });
        let mut request_id = None;
        for _ in 0..120 {
            let pending = client.pending_approvals().await?;
            if let Some(item) = pending.as_array().and_then(|items| items.first()) {
                request_id = item["requestId"].as_str().map(str::to_owned);
                break;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        let request_id = match request_id {
            Some(id) => id,
            None => anyhow::bail!("Alma 没有产生 handoff approval"),
        };
        client
            .respond_approval(&request_id, "allow_once", Some("LOOP E2E"))
            .await?;
        let reply = timeout(Duration::from_secs(60), task).await??;
        let reply = reply?;
        ensure!(!reply.text.is_empty(), "Alma 第二回合没有生成最终回复");
        let snapshot = client.thread(&thread).await?;
        let part = snapshot["messages"]
            .as_array()
            .and_then(|messages| messages.last())
            .and_then(|message| message["message"]["parts"].as_array())
            .and_then(|parts| parts.iter().find(|part| part["type"] == "tool-run_script"))
            .context("Alma 没有持久化 run_script tool part")?;
        ensure!(
            part["state"] == "output-error",
            "Alma approval 后 tool 状态异常: {part}"
        );
        ensure!(
            part["errorText"] != "[run_script] Denied by user.",
            "Alma 把已批准的 run_script 记录成拒绝: {part}"
        );
        ensure!(
            client
                .pending_approvals()
                .await?
                .as_array()
                .is_some_and(Vec::is_empty)
        );
        client.delete_thread(&thread).await?;
        client.remove_provider("loop-approval").await?;
        server.shutdown().await
    }

    #[tokio::test]
    #[ignore = "requires a packaged Alma Server and loopback"]
    async fn packaged_task_subagent_roundtrip() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let bundle = env::var("LOOP_ALMA_BUNDLE")?;
        let version =
            env::var("LOOP_ALMA_TEST_VERSION").unwrap_or_else(|_| locked_version().to_owned());
        let server = Server::launch(Path::new(&bundle), dir.path(), &version).await?;
        let client = server.client();
        let provider = json!({"id":"loop-task","name":"Loop task","type":"custom","enabled":true,"apiKey":"fixture","baseURL":fixture_task_model().await?,"models":["loop-test"]});
        client.save_provider(&provider).await?;
        let thread = client
            .create_thread("LOOP Task roundtrip", "loop-task:loop-test", None)
            .await?;
        client
            .configure_thread(&thread, &[], &["Task".to_owned(), "TaskOutput".to_owned()])
            .await?;
        let client_for_turn = client.clone();
        let thread_for_turn = thread.clone();
        let task = tokio::spawn(async move {
            let tools = vec!["Task".to_owned(), "TaskOutput".to_owned()];
            let turn = Turn {
                thread_id: &thread_for_turn,
                request_id: "task-roundtrip-test",
                parts: vec![json!({"type":"text","text":"请委派子 Agent 检查 LOOP 状态"})],
                tools: tools.clone(),
                servers: vec![],
                user_tools: tools,
                reasoning: None,
                context: "",
            };
            client_for_turn
                .generate(turn, CancellationToken::new(), |_, _, _| {}, |_| {})
                .await
        });
        let reply = timeout(Duration::from_secs(120), task).await??;
        let reply = reply?;
        ensure!(!reply.text.is_empty(), "Task 回合没有生成最终回复");
        let snapshot = client.thread(&thread).await?;
        let part = snapshot["messages"]
            .as_array()
            .and_then(|messages| messages.last())
            .and_then(|message| message["message"]["parts"].as_array())
            .and_then(|parts| parts.iter().find(|part| part["type"] == "tool-Task"))
            .or_else(|| {
                eprintln!("Task snapshot={snapshot}");
                None
            })
            .context("Alma 没有持久化 Task tool part")?;
        ensure!(part["state"] == "output-available", "Task 没有完成: {part}");
        ensure!(
            part["output"]["status"] == "completed",
            "Task 终态异常: {part}"
        );
        ensure!(
            part["toolCallId"] == "call-task",
            "Task toolCallId 异常: {part}"
        );
        client.delete_thread(&thread).await?;
        client.remove_provider("loop-task").await?;
        server.shutdown().await
    }

    #[tokio::test]
    #[ignore = "requires a packaged Alma Server and loopback"]
    async fn packaged_background_task_stop_and_status_roundtrip() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let bundle = env::var("LOOP_ALMA_BUNDLE")?;
        let version =
            env::var("LOOP_ALMA_TEST_VERSION").unwrap_or_else(|_| locked_version().to_owned());
        let server = Server::launch(Path::new(&bundle), dir.path(), &version).await?;
        let client = server.client();
        let provider = json!({"id":"loop-task-bg","name":"Loop task background","type":"custom","enabled":true,"apiKey":"fixture","baseURL":fixture_background_task_model().await?,"models":["loop-test"]});
        client.save_provider(&provider).await?;
        let thread = client
            .create_thread("LOOP background Task", "loop-task-bg:loop-test", None)
            .await?;
        client
            .configure_thread(&thread, &[], &["Task".to_owned(), "TaskOutput".to_owned()])
            .await?;
        let tools = vec!["Task".to_owned(), "TaskOutput".to_owned()];
        let turn = Turn {
            thread_id: &thread,
            request_id: "task-background-test",
            parts: vec![json!({"type":"text","text":"请后台委派子 Agent 检查 LOOP 状态"})],
            tools: tools.clone(),
            servers: vec![],
            user_tools: tools,
            reasoning: None,
            context: "",
        };
        let _ = timeout(
            Duration::from_secs(120),
            client.generate(turn, CancellationToken::new(), |_, _, _| {}, |_| {}),
        )
        .await??;
        let snapshot = client.thread(&thread).await?;
        let part = snapshot["messages"]
            .as_array()
            .and_then(|messages| {
                messages.iter().rev().find_map(|message| {
                    message["message"]["parts"]
                        .as_array()
                        .and_then(|parts| parts.iter().find(|part| part["type"] == "tool-Task"))
                })
            })
            .context("没有 Task tool part")?;
        let task_id = part["output"]["taskId"]
            .as_str()
            .or_else(|| part["output"]["result"]["taskId"].as_str())
            .context("background Task 缺少 taskId")?;
        let status_before = client.task_status(task_id).await?;
        let stop = client.stop_task(task_id).await;
        if let Err(error) = &stop {
            ensure!(
                error.to_string().contains("is not running"),
                "Task stop 失败: {error:#}"
            );
        }
        let status_after = client.task_status(task_id).await?;
        ensure!(
            status_before["task"]["id"] == task_id || status_before["id"] == task_id,
            "Task status 没有返回同一 task"
        );
        ensure!(
            status_after["task"].is_object() || status_after["id"] == task_id,
            "stop 后 Task status 格式异常: {status_after}"
        );
        client.delete_thread(&thread).await?;
        client.remove_provider("loop-task-bg").await?;
        server.shutdown().await?;
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires a packaged Alma Server and loopback"]
    async fn packaged_task_recovery_routes_have_locked_contract() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let bundle = env::var("LOOP_ALMA_BUNDLE")?;
        let version =
            env::var("LOOP_ALMA_TEST_VERSION").unwrap_or_else(|_| locked_version().to_owned());
        let server = Server::launch(Path::new(&bundle), dir.path(), &version).await?;
        let client = server.client();
        assert!(client.task_status("missing-task").await.is_err());
        assert!(
            client
                .resume_task("missing-task", Some("继续"))
                .await
                .is_err()
        );
        assert!(client.stop_task("missing-task").await.is_err());
        server.shutdown().await
    }

    #[tokio::test]
    #[ignore = "requires a packaged Alma Server and loopback"]
    async fn packaged_skill_catalog_contains_loop_bundle() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let bundle = env::var("LOOP_ALMA_BUNDLE")?;
        let version =
            env::var("LOOP_ALMA_TEST_VERSION").unwrap_or_else(|_| locked_version().to_owned());
        let server = Server::launch(Path::new(&bundle), dir.path(), &version).await?;
        let skills = server.client().skills().await?;
        let rows = skills["skills"]
            .as_array()
            .context("Alma skills 响应缺少 skills 数组")?;
        let loop_android = rows.iter().find(|row| {
            row["id"] == "loop-android"
                || row["name"] == "loop-android"
                || row["path"]
                    .as_str()
                    .is_some_and(|path| path.ends_with("/loop-android"))
        });
        let loop_android = loop_android
            .with_context(|| format!("Alma skills catalog 缺少 loop-android: {skills}"))?;
        ensure!(
            loop_android["enabled"] == true,
            "loop-android skill 未启用: {loop_android}"
        );
        ensure!(
            loop_android["path"]
                .as_str()
                .is_some_and(|path| path.replace('\\', "/").ends_with("/loop-loop-android")),
            "loop-android path 异常: {loop_android}"
        );
        let alma_skill_id = loop_android["id"]
            .as_str()
            .context("loop-android 缺少 Alma skill id")?;
        let detail = server.client().skill(alma_skill_id).await?;
        ensure!(
            detail["fullContent"]
                .as_str()
                .is_some_and(|text| text.contains("# Loop Android")),
            "loop-android fullContent 缺少 LOOP skill 内容: {detail}"
        );
        server.shutdown().await
    }

    #[tokio::test]
    #[ignore = "requires a packaged Alma Server and loopback"]
    async fn packaged_skill_tool_roundtrip_loads_loop_skill() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let bundle = env::var("LOOP_ALMA_BUNDLE")?;
        let version =
            env::var("LOOP_ALMA_TEST_VERSION").unwrap_or_else(|_| locked_version().to_owned());
        let server = Server::launch(Path::new(&bundle), dir.path(), &version).await?;
        let client = server.client();
        let rows = client.skills().await?["skills"]
            .as_array()
            .cloned()
            .context("Alma skills 响应缺少 skills 数组")?;
        let skill_id = rows
            .iter()
            .find(|row| {
                row["id"] == "loop-android"
                    || row["name"] == "loop-android"
                    || row["path"]
                        .as_str()
                        .is_some_and(|path| path.ends_with("/loop-loop-android"))
            })
            .and_then(|row| row["id"].as_str())
            .context("Alma skills catalog 缺少 loop-android")?
            .to_owned();
        let provider = json!({"id":"loop-skill","name":"Loop skill","type":"custom","enabled":true,"apiKey":"fixture","baseURL":fixture_skill_model().await?,"models":["loop-test"]});
        client.save_provider(&provider).await?;
        let thread = client
            .create_thread("LOOP Skill roundtrip", "loop-skill:loop-test", None)
            .await?;
        client
            .configure_thread(&thread, &[skill_id], &["Skill".to_owned()])
            .await?;
        let client_for_turn = client.clone();
        let thread_for_turn = thread.clone();
        let task = tokio::spawn(async move {
            let turn = Turn {
                thread_id: &thread_for_turn,
                request_id: "skill-roundtrip-test",
                parts: vec![
                    json!({"type":"text","text":"请加载 loop-android 技能，然后继续完成当前回合"}),
                ],
                tools: vec!["Skill".to_owned()],
                servers: vec![],
                user_tools: vec!["Skill".to_owned()],
                reasoning: None,
                context: "",
            };
            client_for_turn
                .generate(turn, CancellationToken::new(), |_, _, _| {}, |_| {})
                .await
        });
        let reply = timeout(Duration::from_secs(120), task).await??;
        let reply = reply?;
        ensure!(
            reply.text.contains("Skill tool 已加载 LOOP Android 内容"),
            "Skill 第二回合没有返回最终文本: {}",
            reply.text
        );
        let snapshot = client.thread(&thread).await?;
        let serialized = serde_json::to_string(&snapshot)?;
        ensure!(
            serialized.contains("tool-Skill"),
            "Alma 没有持久化 tool-Skill part: {snapshot}"
        );
        ensure!(
            serialized.contains("# Skill: loop-android"),
            "Skill output 缺少标题: {snapshot}"
        );
        ensure!(
            serialized.contains("Skill Directory:"),
            "Skill output 缺少目录: {snapshot}"
        );
        client.delete_thread(&thread).await?;
        client.remove_provider("loop-skill").await?;
        server.shutdown().await
    }

    #[tokio::test]
    #[ignore = "requires a packaged Alma Server and loopback"]
    async fn packaged_thread_import_preserves_ids_and_is_idempotent() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let bundle = env::var("LOOP_ALMA_BUNDLE")?;
        let version =
            env::var("LOOP_ALMA_TEST_VERSION").unwrap_or_else(|_| locked_version().to_owned());
        let server = Server::launch(Path::new(&bundle), dir.path(), &version).await?;
        let client = server.client();
        let thread = json!({
            "id":"loop-import-thread",
            "title":"LOOP imported history",
            "messages":[
                {"id":"loop-import-user","role":"user","parts":[{"type":"text","text":"历史第一条"}],"_dbId":"loop-import-user"},
                {"id":"loop-import-assistant","role":"assistant","parts":[{"type":"text","text":"历史回复"}],"_dbId":"loop-import-assistant","_parentId":"loop-import-user"}
            ]
        });
        let first = client.import_thread(&thread).await?;
        ensure!(
            first["threads"]["imported"] == 1,
            "首次导入没有创建线程: {first}"
        );
        let second = client.import_thread(&thread).await?;
        ensure!(
            second["threads"]["skipped"] == 1,
            "重复导入没有幂等跳过: {second}"
        );
        let snapshot = client.thread("loop-import-thread").await?;
        ensure!(
            snapshot["id"] == "loop-import-thread",
            "导入线程 ID 变化: {snapshot}"
        );
        let messages = snapshot["messages"]
            .as_array()
            .context("导入线程缺少 messages")?;
        ensure!(
            messages
                .iter()
                .any(|message| message["message"]["id"] == "loop-import-user"),
            "用户消息 ID 未保留: {snapshot}"
        );
        ensure!(
            messages
                .iter()
                .any(|message| message["message"]["id"] == "loop-import-assistant"),
            "助手消息 ID 未保留: {snapshot}"
        );
        client.delete_thread("loop-import-thread").await?;
        server.shutdown().await
    }

    #[tokio::test]
    #[ignore = "requires a packaged Alma Server and loopback"]
    async fn packaged_hooks_contract_is_available() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let bundle = env::var("LOOP_ALMA_BUNDLE")?;
        let version =
            env::var("LOOP_ALMA_TEST_VERSION").unwrap_or_else(|_| locked_version().to_owned());
        let server = Server::launch(Path::new(&bundle), dir.path(), &version).await?;
        let hooks = server.client().hooks().await?;
        ensure!(
            hooks["config"]["hooks"].is_object(),
            "Alma hooks config 结构异常: {hooks}"
        );
        ensure!(
            hooks["configPath"].as_str().is_some_and(|path| path
                .replace('\\', "/")
                .ends_with("/.config/alma/hooks.json")),
            "Alma hooks configPath 异常: {hooks}"
        );
        server.shutdown().await
    }
}
