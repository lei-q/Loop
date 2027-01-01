//! Desktop adapter. Setup and runtime ownership live in the plugin process.
use crate::mcp_client::Client;
use anyhow::{Result, ensure};
use loop_core::{ext_plugin, settings};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::LazyLock,
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use tokio::process::Command;
mod bundled;
pub use bundled::remember_removal;
pub(crate) mod phones;
#[cfg(test)]
mod tests;

static CLIENT: Client = Client::new();
static LIFETIME: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());
pub async fn lease() -> tokio::sync::RwLockReadGuard<'static, ()> {
    LIFETIME.read().await
}

pub async fn disconnect() -> Result<tokio::sync::RwLockWriteGuard<'static, ()>> {
    let guard = LIFETIME
        .try_write()
        .map_err(|_| anyhow::anyhow!("请先停止正在执行的 SMA 任务或环境安装"))?;
    CLIENT.close().await?;
    let mut view = VIEW.lock().unwrap();
    *view = json!({"revision":view["revision"].as_u64().unwrap_or_default()+1,"phase":"","stage":"check","scripts":[],"tools":{},"ready":false});
    Ok(guard)
}
static VIEW: LazyLock<std::sync::Mutex<Value>> = LazyLock::new(|| {
    std::sync::Mutex::new(
        json!({"revision":0,"phase":"","stage":"check","scripts":[],"tools":{},"ready":false}),
    )
});
static MONITOR: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());
fn binary() -> &'static str {
    if cfg!(windows) {
        "sma-mcp.exe"
    } else {
        "sma-mcp"
    }
}
fn installed() -> Result<PathBuf> {
    Ok(ext_plugin::plugins_dir(&settings::path())?.join("sma"))
}
pub fn enabled() -> bool {
    require_enabled().is_ok()
}
pub fn for_chat() -> bool {
    require_chat().is_ok()
}
pub fn require_enabled() -> Result<()> {
    require_access(false)
}
pub fn require_chat() -> Result<()> {
    require_access(true)
}

// Discovery only needs a usable plugin. The environment can still be installing.
fn require_access(chat: bool) -> Result<()> {
    let view = VIEW.lock().unwrap().clone();
    check_access(&settings::path(), &view, chat)
}

fn check_access(path: &Path, view: &Value, chat: bool) -> Result<()> {
    if view["stage"] == "plugin" {
        anyhow::bail!("{}", environment_error(view));
    }
    if let Some(stage) = blocked_stage(path, chat)? {
        anyhow::bail!("{}", environment_error(&json!({"stage": stage})));
    }
    Ok(())
}

fn blocked_stage(path: &Path, chat: bool) -> Result<Option<&'static str>> {
    let directory = ext_plugin::plugins_dir(path)?.join("sma");
    if !directory.is_dir() {
        return Ok(Some("missing"));
    }
    let settings =
        settings::load(path).map_err(|e| anyhow::anyhow!("读取 SMA 插件设置失败：{e:#}"))?;
    let Some(state) = settings.extra.get("plugins").and_then(|v| v.get("sma")) else {
        return Ok(Some("disabled"));
    };
    if state["enabled"] != true {
        return Ok(Some("disabled"));
    }
    if !state["approvedAt"].is_i64() {
        return Ok(Some("approval"));
    }
    ensure!(
        directory.join(binary()).is_file(),
        "SMA 插件程序缺失，请在「设置 → 插件」重新安装 SMA"
    );
    Ok((chat && state["chat"] == false).then_some("chat"))
}

pub fn environment_error(state: &Value) -> String {
    match state["stage"].as_str() {
        Some("missing") => return "SMA 未安装，请到「设置 → 插件」安装 SMA".into(),
        Some("disabled") => return "SMA 已停用，请到「设置 → 插件」打开 SMA".into(),
        Some("approval") => {
            return "SMA 等待运行授权，请到「设置 → 插件 → SMA」确认允许运行".into();
        }
        Some("chat") => {
            return "SMA 对话权限已关闭，请到「设置 → 插件 → SMA → 使用范围」开启「对话」".into();
        }
        _ => {}
    }
    let reason = if state["stage"] == "plugin" {
        "SMA 插件初始化失败"
    } else {
        match state["phase"].as_str() {
            Some("checking") => return "SMA 正在检查运行环境，请稍后重试".into(),
            Some("installing") => return "SMA 正在安装运行环境，请稍后重试".into(),
            Some("cancelled") => "SMA 运行环境安装已取消",
            _ => "SMA 运行环境未就绪",
        }
    };
    let detail = state["error"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|s| format!("：{s}"))
        .unwrap_or_default();
    format!("{reason}{detail}。请到「设置 → 设备与云机 → 查看环境」检查并重试")
}
fn prepare(app: &AppHandle, explicit: bool) -> Result<bool> {
    let src = app.path().resource_dir()?.join("resources/sma");
    #[cfg(debug_assertions)]
    let src = if src.join(binary()).exists() {
        src
    } else {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../sma-mcp/plugin")
    };
    if !bundled::prepare(&settings::path(), &src, explicit)? {
        return Ok(false);
    }
    loop_core::sma::load_catalog(&installed()?.join("sma_script_specs.json"))?;
    Ok(true)
}
pub async fn call(name: &str, args: Value) -> Result<Value> {
    if !matches!(name, "sma_cancel" | "sma_progress" | "sma_result") {
        require_enabled()?;
    }
    let mut cmd = Command::new(installed()?.join(binary()));
    cmd.env_clear();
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
        if let Some(v) = std::env::var_os(key) {
            cmd.env(key, v);
        }
    }
    cmd.env("LOOP_SETTINGS", settings::path())
        .env("ECHO_HAND_ADB", loop_device::adb::adb_path());
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    CLIENT.call(cmd, name, args).await
}
#[tauri::command]
pub fn loop_sma_env_state() -> Value {
    let view = VIEW.lock().unwrap().clone();
    if view["stage"] == "plugin" {
        return view;
    }
    match blocked_stage(&settings::path(), false) {
        Ok(None) => view,
        Ok(Some(stage)) => {
            json!({"revision":view["revision"],"phase":"","stage":stage,"scripts":[],"tools":{},"ready":false})
        }
        Err(error) => {
            json!({"revision":view["revision"],"phase":"error","stage":"plugin","error":error.to_string(),"scripts":[],"tools":{},"ready":false})
        }
    }
}
fn publish(app: &AppHandle, mut view: Value) {
    let mut last = VIEW.lock().unwrap();
    view["revision"] = json!(last["revision"].as_u64().unwrap_or(0) + 1);
    *last = view.clone();
    drop(last);
    let _ = app.emit("loop://sma-env", view);
}
async fn monitor(app: &AppHandle, args: Value) -> Result<()> {
    let mut view = call("sma_setup", args).await?;
    loop {
        let busy = matches!(view["phase"].as_str(), Some("checking" | "installing"));
        publish(app, view);
        if !busy {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        view = call("sma_status", json!({})).await?;
    }
}
fn start(app: AppHandle, args: Value) -> Result<(), String> {
    require_enabled().map_err(|e| e.to_string())?;
    let lifetime = LIFETIME.try_read().map_err(|_| "插件正在更新".to_owned())?;
    let guard = MONITOR
        .try_write()
        .map_err(|_| "正在检查插件或手机环境".to_owned())?;
    tauri::async_runtime::spawn(async move {
        if let Err(e) = monitor(&app, args).await {
            publish(
                &app,
                json!({"phase":"error","error":e.to_string(),"stage":"check","scripts":[],"tools":{},"ready":false}),
            );
        }
        drop((guard, lifetime));
        phones::wake();
    });
    Ok(())
}
fn initialize(app: AppHandle, explicit: bool) -> Result<(), String> {
    let guard = LIFETIME
        .try_write()
        .map_err(|_| "SMA 正在使用中".to_owned())?;
    match prepare(&app, explicit) {
        Ok(false) if !explicit => return Ok(()),
        Ok(false) => return Err(environment_error(&loop_sma_env_state())),
        Err(e) => {
            publish(
                &app,
                json!({"phase":"error","stage":"plugin","error":format!("{e:#}"),
                "scripts":[],"tools":{},"ready":false}),
            );
            return Err(format!("{e:#}"));
        }
        Ok(true) => {}
    }
    publish(
        &app,
        json!({"phase":"checking","stage":"check","scripts":[],"tools":{},"ready":false}),
    );
    drop(guard);
    start(app, json!({}))
}
pub fn resume(app: AppHandle) -> Result<(), String> {
    initialize(app, false)
}
#[tauri::command]
pub fn loop_sma_env_check(app: AppHandle) -> Result<(), String> {
    let view = loop_sma_env_state();
    if view["phase"] == "" || view["stage"] == "plugin" {
        return initialize(app, false);
    }
    start(app, json!({}))
}
#[tauri::command]
pub fn loop_sma_env_install(app: AppHandle) -> Result<(), String> {
    let view = loop_sma_env_state();
    if view["phase"] == "" || view["stage"] == "plugin" {
        return initialize(app, true);
    }
    start(app, json!({}))
}
#[tauri::command]
pub async fn loop_sma_env_cancel() -> Result<(), String> {
    call("sma_setup", json!({"cancel":true}))
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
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
            json!({"component":key,"path":folder.into_path().map_err(|e|e.to_string())?}),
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
    start(app, json!({"component":key,"path":path}))
}
