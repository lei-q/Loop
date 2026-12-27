//! Desktop adapter. Setup and runtime ownership live in the plugin process.
use crate::mcp_client::Client;
use anyhow::{Result, ensure};
use loop_core::{ext_plugin, settings};
use serde_json::{Value, json};
use std::{path::PathBuf, sync::LazyLock, time::Duration};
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
    available(false)
}
pub fn for_chat() -> bool {
    available(true)
}
fn available(chat: bool) -> bool {
    if VIEW.lock().unwrap()["stage"] == "plugin" {
        return false;
    }
    let path = settings::path();
    let Ok(s) = settings::load(&path) else {
        return false;
    };
    let Some(state) = s.extra.get("plugins").and_then(|v| v.get("sma")) else {
        return false;
    };
    (!chat || state["chat"] != false)
        && state["enabled"] == true
        && state["approvedAt"].is_i64()
        && installed().is_ok_and(|p| p.join(binary()).is_file())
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
        ensure!(enabled(), "请在设置中安装并启用 SMA 插件");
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
    if view["stage"] == "plugin" || enabled() {
        view
    } else {
        let stage = if !installed().is_ok_and(|p| p.is_dir()) {
            "missing"
        } else if settings::load(&settings::path())
            .ok()
            .and_then(|s| s.extra.get("plugins")?.get("sma")?["enabled"].as_bool())
            == Some(true)
        {
            "approval"
        } else {
            "disabled"
        };
        json!({"revision":view["revision"],"phase":"","stage":stage,"scripts":[],"tools":{},"ready":false})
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
    if !enabled() {
        return Err("请先安装并启用 SMA 插件".into());
    }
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
        Ok(false) => return Err("请在插件设置中启用并允许 SMA 运行".into()),
        Err(e) => {
            publish(
                &app,
                json!({"phase":"error","stage":"plugin","error":e.to_string(),
                "scripts":[],"tools":{},"ready":false}),
            );
            return Err(e.to_string());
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
