//! Codex app-server runtime managed by Loop. The binary is downloaded into ~/.loop/codex,
//! never looked up from the user's PATH in normal operation.
use crate::AppState;
use loop_core::agent::Agent;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};

type R<T> = Result<T, String>;
pub const CODEX_VERSION: &str = "0.179.0";

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexState {
    /// missing | downloading | extracting | verifying | ready | error
    pub phase: String,
    pub path: Option<String>,
    pub version: Option<String>,
    pub downloaded: Option<u64>,
    pub total: Option<u64>,
    pub error: Option<String>,
    pub install_dir: String,
    pub package_url: String,
    pub os: &'static str,
    pub arch: &'static str,
}

struct Setup {
    state: Mutex<CodexState>,
    cancel: AtomicBool,
    busy: AtomicBool,
}
static APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();
static SETUP: LazyLock<Setup> = LazyLock::new(|| {
    let dir = install_dir();
    Setup {
        state: Mutex::new(state_for(&dir)),
        cancel: AtomicBool::new(false),
        busy: AtomicBool::new(false),
    }
});

fn os() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(windows) {
        "windows"
    } else {
        "linux"
    }
}
fn arch() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    }
}
fn package_url() -> String {
    let platform = if os() == "windows" { "win32" } else { os() };
    format!(
        "https://registry.npmjs.org/@openai/codex/-/codex-{CODEX_VERSION}-{platform}-{}.tgz",
        arch()
    )
}
fn home_dir() -> PathBuf {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from)
        .unwrap_or_default()
}
fn install_dir() -> PathBuf {
    home_dir().join(".loop").join("codex").join(CODEX_VERSION)
}
fn executable(dir: &Path) -> PathBuf {
    let name = if cfg!(windows) { "codex.exe" } else { "codex" };
    dir.join("package")
        .join("vendor")
        .join(target_triple())
        .join("bin")
        .join(name)
}
fn target_triple() -> &'static str {
    match (os(), arch()) {
        ("darwin", "arm64") => "aarch64-apple-darwin",
        ("darwin", "x64") => "x86_64-apple-darwin",
        ("linux", "arm64") => "aarch64-unknown-linux-musl",
        ("linux", "x64") => "x86_64-unknown-linux-musl",
        ("windows", "arm64") => "aarch64-pc-windows-msvc",
        _ => "x86_64-pc-windows-msvc",
    }
}
fn state_for(dir: &Path) -> CodexState {
    let p = executable(dir);
    let ready = p.is_file();
    CodexState {
        phase: if ready { "ready" } else { "missing" }.into(),
        path: ready.then(|| p.display().to_string()),
        version: ready.then(|| CODEX_VERSION.into()),
        install_dir: dir.display().to_string(),
        package_url: package_url(),
        os: os(),
        arch: arch(),
        ..Default::default()
    }
}
fn remember(app: &AppHandle) {
    let _ = APP.set(app.clone());
}
fn update(f: impl FnOnce(&mut CodexState)) -> CodexState {
    let s = {
        let mut st = SETUP.state.lock().unwrap();
        f(&mut st);
        st.clone()
    };
    if let Some(app) = APP.get() {
        let _ = app.emit("loop://codex", &s);
    }
    s
}

pub fn current() -> CodexState {
    let mut state = SETUP.state.lock().unwrap();
    if matches!(state.phase.as_str(), "ready" | "missing") {
        *state = state_for(&install_dir());
    } else if state.phase == "error" && state.path.is_none() {
        // A previous install may have been completed outside this process.
        let found = state_for(&install_dir());
        if found.path.is_some() {
            *state = found;
        }
    }
    state.clone()
}

/// Resolve the managed Codex executable used for new computer tasks. Tests may
/// inject an isolated app-server fixture without changing the installed runtime.
pub fn task_executable() -> Result<PathBuf, String> {
    #[cfg(test)]
    if let Some(path) = TEST_TASK_EXECUTABLE
        .get_or_init(|| std::sync::Mutex::new(None))
        .lock()
        .unwrap()
        .clone()
    {
        return Ok(path);
    }
    let state = current();
    state.path.map(PathBuf::from).ok_or_else(|| {
        let reason = state
            .error
            .unwrap_or_else(|| "Loop 专用的 Codex 尚未安装".into());
        format!("{reason}。请在桌面端「设置 → 常用设置 → 电脑任务运行环境」安装 Codex。")
    })
}

#[cfg(test)]
static TEST_TASK_EXECUTABLE: std::sync::OnceLock<std::sync::Mutex<Option<PathBuf>>> =
    std::sync::OnceLock::new();

#[cfg(test)]
pub fn set_task_executable_for_test(path: Option<PathBuf>) {
    *TEST_TASK_EXECUTABLE
        .get_or_init(|| std::sync::Mutex::new(None))
        .lock()
        .unwrap() = path;
}

#[tauri::command]
pub async fn loop_codex_probe(state: State<'_, AppState>) -> R<CodexState> {
    let st = current();
    let Some(path) = st.path.clone() else {
        return Ok(st);
    };
    let result = state
        .engine
        .agent
        .call("codex_probe", serde_json::json!({ "executable": path }))
        .await;
    match result {
        Ok(_) => Ok(update(|s| {
            s.phase = "ready".into();
            s.error = None;
        })),
        Err(e) => Ok(update(|s| {
            s.phase = "error".into();
            s.error = Some(format!("Codex app-server 探针失败：{e:#}"));
        })),
    }
}

#[tauri::command]
pub fn loop_codex_status() -> CodexState {
    current()
}

#[tauri::command]
pub fn loop_codex_cancel() {
    SETUP.cancel.store(true, Ordering::SeqCst);
}

#[tauri::command]
pub fn loop_codex_install(app: AppHandle, _state: State<'_, AppState>) -> R<()> {
    remember(&app);
    if SETUP.busy.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    SETUP.cancel.store(false, Ordering::SeqCst);
    update(|s| {
        s.phase = "downloading".into();
        s.error = None;
        s.downloaded = Some(0);
        s.total = None;
    });
    tauri::async_runtime::spawn(async {
        let result = install(install_dir()).await;
        if let Err(e) = result {
            update(|s| {
                s.phase = if e == "cancelled" { "missing" } else { "error" }.into();
                s.error = (e != "cancelled").then_some(e);
                s.downloaded = None;
                s.total = None;
            });
        }
        SETUP.busy.store(false, Ordering::SeqCst);
    });
    Ok(())
}

async fn install(dir: PathBuf) -> Result<(), String> {
    let home = dir.parent().ok_or("找不到 Codex 安装目录")?.to_path_buf();
    if executable(&dir).is_file() {
        update(|s| *s = state_for(&dir));
        return Ok(());
    }
    let codex_home = home.join("home");
    std::fs::create_dir_all(&codex_home).map_err(|e| format!("创建 Codex 目录失败：{e}"))?;
    let part = home.join(format!("codex-{CODEX_VERSION}.tgz.part"));
    download(&package_url(), &part).await?;
    if SETUP.cancel.load(Ordering::SeqCst) {
        let _ = std::fs::remove_file(&part);
        return Err("cancelled".into());
    }
    update(|s| s.phase = "extracting".into());
    let tmp = home.join(format!(".codex-{CODEX_VERSION}-new"));
    if tmp.exists() {
        std::fs::remove_dir_all(&tmp)
            .map_err(|e| format!("清理 Codex 临时目录失败（{}）：{e}", tmp.display()))?;
    }
    std::fs::create_dir(&tmp).map_err(|e| e.to_string())?;
    let result = extract_tgz(&part, &tmp);
    let _ = std::fs::remove_file(&part);
    result?;
    let bin = executable(&tmp);
    if !bin.is_file() {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err("Codex 包中没有当前平台的二进制".into());
    }
    update(|s| s.phase = "verifying".into());
    #[cfg(unix)]
    prepare(&bin).await;
    if !codex_version(&bin, &codex_home).await {
        return Err("Codex 已下载但无法运行".into());
    }
    if SETUP.cancel.load(Ordering::SeqCst) {
        return Err("cancelled".into());
    }
    if dir.exists() && !executable(&dir).is_file() {
        std::fs::remove_dir_all(&dir)
            .map_err(|e| format!("清理未完成的 Codex 安装失败（{}）：{e}", dir.display()))?;
    }
    if !executable(&dir).is_file() {
        publish(&tmp, &dir).await?;
    }
    update(|s| *s = state_for(&dir));
    Ok(())
}

// Windows can keep the just-verified executable open briefly after --version
// exits. Retry the rename without redownloading or running the binary again.
async fn publish(tmp: &Path, dir: &Path) -> R<()> {
    let mut retries = 0;
    loop {
        match std::fs::rename(tmp, dir) {
            Ok(()) => return Ok(()),
            Err(e)
                if cfg!(windows)
                    && matches!(e.raw_os_error(), Some(5 | 32 | 33))
                    && retries < 10 =>
            {
                retries += 1;
                tokio::time::sleep(Duration::from_millis(100 * retries)).await;
            }
            Err(e) => {
                return Err(format!(
                    "安装 Codex 失败：无法将 {} 移到 {}。请检查目录是否被占用或有写入权限。{e}",
                    tmp.display(),
                    dir.display()
                ));
            }
        }
    }
}

async fn download(url: &str, to: &Path) -> Result<(), String> {
    use futures_util::StreamExt;
    use tokio::io::AsyncWriteExt;
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())?;
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("下载 Codex 失败：{e}"))?
        .error_for_status()
        .map_err(|e| format!("下载 Codex 失败：{e}"))?;
    let total = response.content_length();
    update(|s| s.total = total);
    let mut file = tokio::fs::File::create(to)
        .await
        .map_err(|e| e.to_string())?;
    let mut stream = response.bytes_stream();
    let mut got = 0;
    while let Some(chunk) = stream.next().await {
        if SETUP.cancel.load(Ordering::SeqCst) {
            return Err("cancelled".into());
        }
        let chunk = chunk.map_err(|e| e.to_string())?;
        file.write_all(&chunk).await.map_err(|e| e.to_string())?;
        got += chunk.len() as u64;
        update(|s| s.downloaded = Some(got));
    }
    file.flush().await.map_err(|e| e.to_string())?;
    Ok(())
}

fn safe_path(path: &Path) -> Result<(), String> {
    use std::path::Component;
    if path.components().any(|c| {
        matches!(
            c,
            Component::Prefix(_) | Component::RootDir | Component::ParentDir
        )
    }) {
        return Err("Codex 压缩包包含非法路径".into());
    }
    Ok(())
}
fn extract_tgz(from: &Path, to: &Path) -> Result<(), String> {
    let file = std::fs::File::open(from).map_err(|e| e.to_string())?;
    let decoder = flate2::read::GzDecoder::new(file);
    let mut archive = tar::Archive::new(decoder);
    for item in archive.entries().map_err(|e| e.to_string())? {
        let mut entry = item.map_err(|e| e.to_string())?;
        let kind = entry.header().entry_type();
        if kind.is_symlink() || kind.is_hard_link() {
            return Err("Codex 压缩包包含链接文件".into());
        }
        let path = entry.path().map_err(|e| e.to_string())?.into_owned();
        safe_path(&path)?;
        let out = to.join(&path);
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        entry.unpack(&out).map_err(|e| e.to_string())?;
    }
    Ok(())
}
#[cfg(unix)]
async fn prepare(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755));
    #[cfg(target_os = "macos")]
    {
        let _ = tokio::process::Command::new("/usr/bin/xattr")
            .args(["-d", "com.apple.quarantine"])
            .arg(path)
            .output()
            .await;
    }
}
async fn codex_version(path: &Path, home: &Path) -> bool {
    let mut cmd = tokio::process::Command::new(path);
    cmd.env("CODEX_HOME", home)
        .arg("--version")
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    tokio::time::timeout(Duration::from_secs(20), cmd.output())
        .await
        .ok()
        .and_then(Result::ok)
        .is_some_and(|o| o.status.success())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[tokio::test]
    async fn publish_waits_for_windows_to_release_directory() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = std::env::temp_dir().join(format!("loop-publish-test-{}", std::process::id()));
        let tmp = root.join("staging");
        let dir = root.join("ready");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(&tmp).unwrap();
        let handle = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(0x02000000) // FILE_FLAG_BACKUP_SEMANTICS
            .share_mode(0)
            .open(&tmp)
            .unwrap();
        assert!(std::fs::rename(&tmp, &dir).is_err());
        let (result, ()) = tokio::join!(publish(&tmp, &dir), async {
            tokio::time::sleep(Duration::from_millis(50)).await;
            drop(handle);
        });
        result.unwrap();
        assert!(dir.is_dir());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    #[ignore = "downloads the official platform package"]
    async fn fresh_codex_install() {
        let root = std::env::temp_dir().join(format!("loop-codex-test-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let dir = root.join(CODEX_VERSION);
        let result = install(dir.clone()).await;
        let ready = state_for(&dir).path.is_some();
        std::fs::remove_dir_all(root).unwrap();
        result.unwrap();
        assert!(ready);
    }
    #[test]
    fn package_path_is_platform_specific() {
        let platform = if cfg!(windows) { "win32" } else { os() };
        assert_eq!(
            package_url(),
            format!(
                "https://registry.npmjs.org/@openai/codex/-/codex-{CODEX_VERSION}-{platform}-{}.tgz",
                arch()
            )
        );
    }
    #[test]
    fn polling_does_not_clear_install_progress_or_failure() {
        let original = current();
        for phase in ["downloading", "extracting", "verifying", "error"] {
            update(|s| s.phase = phase.into());
            let observed = current().phase;
            update(|s| *s = original.clone());
            assert_eq!(observed, phase);
        }
    }
    #[test]
    fn tar_paths_reject_escape() {
        assert!(safe_path(Path::new("package/bin/codex")).is_ok());
        assert!(safe_path(Path::new("../escape")).is_err());
        assert!(safe_path(Path::new("/escape")).is_err());
        #[cfg(windows)]
        assert!(safe_path(Path::new("C:escape")).is_err());
    }
}
