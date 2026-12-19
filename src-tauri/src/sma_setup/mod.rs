//! 桌面宿主启动时检查并补齐本机 SMA 环境，所有安装共用执行互斥锁。
mod environment;
mod portable;
pub(crate) mod process;
#[cfg(test)]
mod tests;

use environment::Environment;
#[cfg(test)]
use environment::{supported, trusted_wheel};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use tokio_util::sync::CancellationToken;

#[derive(Clone, Serialize)]
struct Tool {
    version: String,
    path: Option<PathBuf>,
}

// 每次完整扫描都重建快照；缺项不沿用上次成功状态。
#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    revision: u64,
    tools: BTreeMap<String, Tool>,
    phase: &'static str,
    stage: String,
    error: Option<String>,
    ready: bool,
    doctor: Option<bool>,
    pub(crate) scripts: Vec<String>,
    pub(crate) bundle_version: Option<String>,
    pub(crate) bundle_source: Option<String>,
    #[serde(skip)]
    managed_driver: bool,
    can_install: bool,
    install_dir: PathBuf,
}
impl View {
    fn set(&mut self, key: &str, version: &str, path: Option<PathBuf>) {
        self.tools.insert(
            key.to_owned(),
            Tool {
                version: version.into(),
                path,
            },
        );
    }
    fn path(&self, k: &str) -> Option<&Path> {
        self.tools.get(k)?.path.as_deref()
    }
    fn version(&self, k: &str) -> &str {
        self.tools.get(k).map(|t| t.version.as_str()).unwrap_or("")
    }
    fn has(&self, k: &str) -> bool {
        self.tools.contains_key(k)
    }
    fn need_sma(&self) -> bool {
        !self.has("sma") && self.has("python") && self.has("wheel")
    }
    fn need_driver(&self) -> bool {
        self.has("node") && self.has("npm") && !self.has("driver")
    }
    fn needs_runtime(&self, key: &str) -> bool {
        !self.has(key) || (key == "node" && !self.has("npm") && !self.has("driver"))
    }
    fn can_install(&self) -> bool {
        self.need_sma()
            || self.need_driver()
            || ["python", "node", "java"]
                .iter()
                .any(|k| self.needs_runtime(k))
    }
    pub(crate) fn ready(&self) -> bool {
        ["python", "sma", "node", "appium", "driver", "adb", "java"]
            .iter()
            .all(|k| self.has(k))
    }
}

#[derive(Default)]
struct Setup {
    view: View,
    job: Option<CancellationToken>,
    finished: CancellationToken,
    running: usize,
}
static SETUP: LazyLock<Mutex<Setup>> = LazyLock::new(Default::default);
const EVENT: &str = "loop://sma-env";
pub(crate) fn root() -> PathBuf {
    loop_core::settings::path().with_file_name("sma")
}
fn update(app: &AppHandle, f: impl FnOnce(&mut Setup)) -> View {
    let view = {
        let mut setup = SETUP.lock().unwrap();
        f(&mut setup);
        let v = &mut setup.view;
        v.revision += 1;
        v.install_dir = root();
        v.ready = v.ready();
        v.can_install = v.can_install();
        v.clone()
    };
    let _ = app.emit(EVENT, &view);
    view
}

#[tauri::command]
pub fn loop_sma_env_state() -> View {
    SETUP.lock().unwrap().view.clone()
}

#[tauri::command]
pub fn loop_sma_env_cancel() {
    let setup = SETUP.lock().unwrap();
    if setup.view.phase == "installing"
        && let Some(job) = &setup.job
    {
        job.cancel();
    }
}

enum Action {
    Check,
    Install,
    Choose(String, PathBuf),
}
fn start(app: AppHandle, action: Action) -> Result<(), String> {
    let cancel = CancellationToken::new();
    let installing = matches!(action, Action::Install);
    {
        let mut setup = SETUP.lock().unwrap();
        if setup.running > 0 {
            return Err("SMA 正在执行，请结束任务后再更换环境".into());
        }
        if setup.job.is_some() {
            return if matches!(action, Action::Check) {
                Ok(())
            } else {
                Err("请等本次检查或安装结束".into())
            };
        }
        setup.finished = CancellationToken::new();
        setup.job = Some(cancel.clone());
    }
    update(&app, |s| {
        s.view.phase = if installing { "installing" } else { "checking" };
        s.view.stage = "check".into();
        s.view.error = None;
    });
    tauri::async_runtime::spawn(async move {
        let mut env = Environment {
            root: root(),
            cancel: cancel.clone(),
        };
        let mut result = Ok(());
        if let Action::Choose(key, path) = action {
            result = env.choose(&key, path).await;
        }
        if result.is_ok() {
            result = match app.path().resource_dir() {
                Ok(dir) => env.prepare_bundle(&dir.join("resources/sma")).await,
                Err(e) => Err(e.to_string()),
            };
        }
        let mut view = env.scan().await;
        if result.is_ok() && view.can_install() && !cancel.is_cancelled() {
            update(&app, |s| {
                view.revision = s.view.revision;
                view.phase = "installing";
                view.stage = "check".into();
                s.view = view.clone();
            });
            let stage = |name: &str| {
                update(&app, |s| s.view.stage = name.to_owned());
            };
            result = env.install(&view, stage).await;
            if result.is_ok() && !cancel.is_cancelled() {
                stage("verify");
            }
            // 取消后也要展示实际完成的项，允许从缺少的步骤重试。
            env.cancel = CancellationToken::new();
            view = env.scan().await;
            if result.is_ok() && (view.can_install() || !view.has("sma") || !view.has("driver")) {
                result = Err("安装后验证未通过，请检查版本和依赖后重试".into());
            }
        }
        update(&app, |s| {
            view.revision = s.view.revision;
            view.stage = std::mem::take(&mut s.view.stage);
            view.phase = if cancel.is_cancelled() {
                "cancelled"
            } else if let Err(e) = result {
                view.error = Some(e);
                "error"
            } else {
                "done"
            };
            s.view = view;
            s.job = None;
            s.finished.cancel();
        });
    });
    Ok(())
}
#[tauri::command]
pub fn loop_sma_env_check(app: AppHandle) -> Result<(), String> {
    start(app, Action::Check)
}
#[tauri::command]
pub fn loop_sma_env_install(app: AppHandle) -> Result<(), String> {
    start(app, Action::Install)
}

/// 文件路径只来自系统选择器，不接受 WebView 传入任意程序名。
#[tauri::command]
pub async fn loop_sma_env_use(app: AppHandle, key: String) -> Result<(), String> {
    let dialog = app.dialog().file();
    if key == "scripts" {
        let Some(folder) = dialog
            .set_title("选择 sma_autoui 下的 script 目录")
            .blocking_pick_folder()
        else {
            return Ok(());
        };
        return start(
            app,
            Action::Choose(key, folder.into_path().map_err(|e| e.to_string())?),
        );
    }
    let dialog = match key.as_str() {
        "python" => dialog.set_title("选择 Python 3.12 或更高版本的可执行文件"),
        "node" => dialog.set_title("选择 Node.js 可执行文件"),
        "wheel" => dialog
            .set_title("选择 SMA 1.5.0 安装包")
            .add_filter("Python wheel", &["whl"]),
        _ => return Err("不支持的组件".into()),
    };
    let Some(file) = dialog.blocking_pick_file() else {
        return Ok(());
    };
    let path = file.into_path().map_err(|e| e.to_string())?;
    start(app, Action::Choose(key, path))
}

/// 检查与执行使用相同的 Python、Node、adb、SDK 和驱动目录。执行期间禁止更换或安装组件。
pub(crate) struct Runtime {
    pub python: PathBuf,
    pub adb: PathBuf,
    pub server: tokio::process::Command,
    _lease: Lease,
}
struct Lease;
impl Drop for Lease {
    fn drop(&mut self) {
        SETUP.lock().unwrap().running -= 1;
    }
}
pub(crate) fn runtime() -> anyhow::Result<Runtime> {
    let mut setup = SETUP.lock().unwrap();
    anyhow::ensure!(setup.job.is_none(), "SMA 环境正在检查或安装，请稍后再试");
    let view = setup.view.clone();
    acquire(&mut setup, &view)
}

fn acquire(setup: &mut Setup, view: &View) -> anyhow::Result<Runtime> {
    anyhow::ensure!(view.ready(), "SMA 运行环境尚未就绪，请稍后重试");
    let env = Environment {
        root: root(),
        cancel: CancellationToken::new(),
    };
    let server = env.server_command(view);
    let python = view.path("sma").unwrap().to_owned();
    let adb = view.path("adb").unwrap().to_owned();
    setup.running += 1;
    Ok(Runtime {
        python,
        adb,
        server,
        _lease: Lease,
    })
}

#[cfg(test)]
pub(crate) fn test_runtime(python: PathBuf) -> Runtime {
    SETUP.lock().unwrap().running += 1;
    Runtime {
        python,
        adb: loop_device::adb::adb_path(),
        server: process::command(Path::new("appium"), None),
        _lease: Lease,
    }
}

/// 定时任务与桌面启动共用同一份检查结果，避免在安装期间读取半成品。
pub(crate) async fn scheduled_runtime() -> anyhow::Result<Runtime> {
    let pending = {
        let setup = SETUP.lock().unwrap();
        setup.job.as_ref().map(|_| setup.finished.clone())
    };
    if let Some(finished) = pending {
        finished.cancelled().await;
    }
    runtime()
}
