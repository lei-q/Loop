//! A workspace owns one meeting engine. Changing pages does not drop the recorder.
use crate::commands::AppState;
use anyhow::{ensure, Context, Result};
use loop_core::{
    agent::Agent,
    ext_mcp::{login_path, which},
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tauri::{Manager, State};
use tauri_plugin_dialog::DialogExt;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::{oneshot, Mutex},
    time::timeout,
};

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>;
type Input = Arc<Mutex<ChildStdin>>;
struct Engine {
    child: Child,
    stdin: Input,
    pending: Pending,
}
pub struct Meetings {
    root: PathBuf,
    engine: Mutex<Option<Engine>>,
    next: AtomicU64,
}
async fn send(input: &Input, msg: &Value) -> Result<()> {
    let mut data = serde_json::to_vec(msg)?;
    data.push(b'\n');
    input.lock().await.write_all(&data).await?;
    Ok(())
}
async fn model(engine: Arc<crate::engine::Engine>, msg: &Value) -> Result<Value> {
    let prompt = msg["prompt"].as_str().context("没有会议文本")?;
    let started = std::time::Instant::now();
    let reply = timeout(
        Duration::from_secs(600),
        engine.agent.call(
            "sma_text",
            json!({
                "prompt":prompt,"meetingTokens":msg["limit"]
            }),
        ),
    )
    .await
    .context("模型超时")??;
    let usage = serde_json::from_value(reply["usage"].clone()).ok();
    let _ = loop_core::runlog::record_call(
        &engine.store,
        None,
        None,
        None,
        "chat",
        reply["model"].as_str().unwrap_or_default(),
        usage.as_ref(),
        reply["costCny"].as_f64().unwrap_or_default(),
        started.elapsed().as_millis() as u64,
    );
    Ok(reply)
}
impl Meetings {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            engine: Mutex::new(None),
            next: AtomicU64::new(1),
        }
    }
    fn launch(&self, dir: &Path, host: Option<Arc<crate::engine::Engine>>) -> Result<Engine> {
        let path = login_path();
        let runtime = self.root.join("runtime");
        let local = runtime.join(if cfg!(windows) {
            "Scripts/python.exe"
        } else {
            "bin/python"
        });
        let python = if runtime.join("ready-v1").is_file() && local.is_file() {
            local
        } else if let Some(p) = std::env::var_os("LOOP_MEETING_PYTHON") {
            PathBuf::from(p)
        } else {
            which(if cfg!(windows) { "python" } else { "python3" }, &path)
                .context("请安装 Python 3.11 或 3.12 并加入 PATH")?
        };
        let entry = dir.join("bridge.py");
        ensure!(entry.is_file(), "未找到会议引擎，请更新桌面应用");
        std::fs::create_dir_all(&self.root)?;
        let mut cmd = Command::new(python);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let mut child = cmd
            .args(["-B", "-E", "-s", "-X", "utf8", "-u"])
            .arg(entry)
            .current_dir(dir)
            .env("PATH", path)
            .env("LOOP_MEETING_DATA", &self.root)
            .env("PYTHONDONTWRITEBYTECODE", "1")
            .env_remove("PYTHONPATH")
            .env_remove("PYTHONHOME")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .context("无法启动会议引擎，请检查 Python 环境")?;
        let stdin = Arc::new(Mutex::new(child.stdin.take().unwrap()));
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let pending: Pending = Default::default();
        let map = pending.clone();
        let input = stdin.clone();
        tauri::async_runtime::spawn(async move {
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if let Some(id) = msg["id"].as_u64() {
                    if let Some(tx) = map.lock().await.remove(&id) {
                        let _ = tx.send(msg);
                    }
                } else if msg["infer"].is_string() {
                    let input = input.clone();
                    let host = host.clone();
                    tauri::async_runtime::spawn(async move {
                        let result = match host {
                            Some(e) => model(e, &msg).await,
                            None => Err(anyhow::anyhow!("未配置模型")),
                        };
                        let response = match result {
                            Ok(v) => json!({"infer":msg["infer"],"result":v}),
                            Err(e) => json!({"infer":msg["infer"],"error":e.to_string()}),
                        };
                        let _ = send(&input, &response).await;
                    });
                }
            }
            map.lock().await.clear();
        });
        Ok(Engine {
            child,
            stdin,
            pending,
        })
    }
    async fn call(
        &self,
        dir: &Path,
        host: Option<Arc<crate::engine::Engine>>,
        op: &str,
        mid: &str,
        body: Value,
    ) -> Result<Value> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        let pending = {
            let mut slot = self.engine.lock().await;
            if let Some(worker) = slot.as_mut() {
                if worker.child.try_wait()?.is_some() {
                    *slot = None;
                    if op == "brief" {
                        anyhow::bail!("录音进程已中断，请打开会议检查已保存的音频")
                    }
                }
            }
            if slot.is_none() {
                if op == "brief" {
                    return Ok(Value::Null);
                }
                *slot = Some(self.launch(dir, host)?);
            }
            let worker = slot.as_ref().unwrap();
            worker.pending.lock().await.insert(id, tx);
            if let Err(e) = send(
                &worker.stdin,
                &json!({"id":id,"op":op,"mid":mid,"body":body}),
            )
            .await
            {
                *slot = None;
                return Err(e);
            }
            worker.pending.clone()
        };
        let response = timeout(
            Duration::from_secs(if matches!(op, "state" | "brief") {
                30
            } else {
                1800
            }),
            rx,
        )
        .await;
        pending.lock().await.remove(&id);
        let mut row = response
            .context("会议引擎响应超时，请检查任务状态")?
            .context("会议进程已退出，请检查 Python 环境后重试")?;
        if let Some(e) = row["error"].as_str() {
            anyhow::bail!("{e}")
        }
        let result = row["result"].take();
        if op == "state" && result["runtime"]["restart"] == true {
            let mut slot = self.engine.lock().await;
            if let Some(w) = slot.as_ref() {
                if Arc::ptr_eq(&w.pending, &pending) && w.pending.lock().await.is_empty() {
                    *slot = None;
                }
            }
        }
        Ok(result)
    }
    pub async fn shutdown(&self) {
        if let Some(mut worker) = self.engine.lock().await.take() {
            let _ = worker.stdin.lock().await.shutdown().await;
            let _ = timeout(Duration::from_secs(20), worker.child.wait()).await;
        }
    }
    fn checked(&self, p: &str) -> Result<PathBuf> {
        let path = Path::new(p).canonicalize()?;
        let parent = path
            .parent()
            .and_then(Path::parent)
            .context("无效的会议目录")?;
        ensure!(
            path.is_file()
                && ["recordings", "favorites"].iter().any(|n| self
                    .root
                    .join(n)
                    .canonicalize()
                    .as_deref()
                    .ok()
                    == Some(parent)),
            "会议文件不存在或已移动"
        );
        Ok(path)
    }
}

#[tauri::command]
pub async fn meeting_call(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    meetings: State<'_, Meetings>,
    op: String,
    mid: String,
    body: Value,
) -> Result<Value, String> {
    if window.label() != "main" {
        return Err("请从会议空间操作".into());
    }
    execute(&app, &state, &meetings, &op, &mid, body)
        .await
        .map_err(|e| format!("{e:#}"))
}
async fn execute(
    app: &tauri::AppHandle,
    state: &AppState,
    m: &Meetings,
    op: &str,
    mid: &str,
    mut body: Value,
) -> Result<Value> {
    ensure!(body.is_object(), "会议参数有误");
    let dir = if cfg!(debug_assertions) {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/meeting")
    } else {
        app.path().resource_dir()?.join("resources/meeting")
    };
    match op {
        "history" => {
            let Some(folder) = app
                .dialog()
                .file()
                .set_title("选择会声 data、recordings、favorites 或单场会议目录")
                .blocking_pick_folder()
            else {
                return Ok(Value::Null);
            };
            body = json!({"folder":folder.into_path().map_err(|e|anyhow::anyhow!(e.to_string()))?});
        }
        "import" => {
            let Some(files) = app
                .dialog()
                .file()
                .add_filter(
                    "会议音视频",
                    &[
                        "mp3", "flac", "m4a", "wav", "ogg", "opus", "aac", "wma", "amr", "aiff",
                        "silk", "mp4", "mov", "mkv", "webm", "m4v",
                    ],
                )
                .blocking_pick_files()
            else {
                return Ok(Value::Null);
            };
            body["files"] = json!(files
                .into_iter()
                .filter_map(|p| p.into_path().ok())
                .collect::<Vec<_>>());
        }
        _ => {}
    }
    let mut result = m
        .call(&dir, Some(state.engine.clone()), op, mid, body.clone())
        .await?;
    if op == "detail" {
        for key in ["audio", "video"] {
            if let Some(src) = result["media"][key].as_str() {
                let path = m.checked(src)?;
                app.asset_protocol_scope().allow_file(&path)?;
            }
        }
    }
    if op == "export" {
        let src = m.checked(result.as_str().context("生成导出文件失败")?)?;
        let fmt = body["format"].as_str().context("请选择导出格式")?;
        let Some(path) = app
            .dialog()
            .file()
            .set_file_name(format!("会议.{fmt}"))
            .add_filter("会议文件", &[fmt])
            .blocking_save_file()
        else {
            return Ok(Value::Null);
        };
        let dst = path
            .into_path()
            .map_err(|e| anyhow::anyhow!(e.to_string()))?;
        ensure!(
            !dst.canonicalize()
                .unwrap_or_else(|_| dst.clone())
                .starts_with(m.root.canonicalize()?),
            "请选择会议数据目录以外的位置"
        );
        tokio::fs::copy(src, &dst).await?;
        result = json!(dst);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn isolated_host_import_and_model_failure() -> Result<()> {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/meeting");
        let root = std::env::temp_dir().join(format!("loop-meeting-{}", rand::random::<u64>()));
        let source = root.join("会声/data/favorites/例会");
        std::fs::create_dir_all(&source)?;
        std::fs::write(
            source.join("meeting.json"),
            r#"{"title":"研发周会","important":true}"#,
        )?;
        std::fs::write(
            source.join("result.json"),
            r#"{"meeting":"研发周会","duration":5.0,"sentences":[{"spk":"0","text":"本周交付","start":1,"end":4}],"speakers":{"0":{"label":"甲"}}}"#,
        )?;
        std::fs::write(source.join("speakers.npz"), "excluded")?;
        let worker = Meetings::new(root.join("LOOP 数据"));
        let call =
            |op: &'static str, id: &'static str, body: Value| worker.call(&dir, None, op, id, body);
        assert!(call("brief", "", json!({})).await?.is_null());
        let history = call("history", "", json!({"folder":root.join("会声")})).await?;
        assert_eq!(history["ids"][0], "例会", "{history}");
        let (a, b) = tokio::join!(
            call("detail", "例会", json!({})),
            call("list", "", json!({}))
        );
        assert_eq!(a?["paragraphs"][0]["text"], "本周交付");
        assert_eq!(b?[0]["favorite"], true);
        assert!(!worker.root.join("favorites/例会/speakers.npz").exists());
        assert!(call("detail", "..", json!({})).await.is_err());
        assert!(call("chat", "例会", json!({"question":"何时？"}))
            .await
            .unwrap_err()
            .to_string()
            .contains("未配置模型"));
        let md = call("export", "例会", json!({"format":"md"})).await?;
        let output = worker.checked(md.as_str().unwrap())?;
        assert!(std::fs::read_to_string(output)?.contains("本周交付"));
        assert!(worker
            .checked(source.join("result.json").to_str().unwrap())
            .is_err());
        worker.shutdown().await;
        assert_eq!(call("list", "", json!({})).await?[0]["title"], "研发周会");
        worker.shutdown().await;
        std::fs::remove_dir_all(root)?;
        Ok(())
    }
}
