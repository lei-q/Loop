//! adb: Loop needs it to talk to phones. At start the UI asks for a check; when adb is
//! missing Loop downloads Google's platform-tools (the current stable release, from Google or
//! a mirror in China) into `~/.loop/platform-tools`, unpacks it, checks that `adb version`
//! runs, and uses it from then on. No admin rights needed. If anything fails the UI walks the
//! user through the same steps by hand; 设置 → adb can run the check again any time.
//!
//! Progress goes to the UI as `loop://adb` events (and `loop_adb_state`).

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};

use crate::AppState;

type R<T> = Result<T, String>;

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdbState {
    /// idle | checking | found | missing | downloading | extracting | verifying | error
    pub phase: String,
    pub path: Option<String>,
    pub version: Option<String>,
    /// loop (installed by Loop) | custom (picked by the user) | system
    pub source: Option<String>,
    pub downloaded: Option<u64>,
    pub total: Option<u64>,
    pub error: Option<String>,
    /// download | extract | verify — where the automatic install stopped.
    pub failed_step: Option<String>,
    /// The user closed the dialog; it won't open by itself again.
    pub dismissed: bool,
    /// Where Loop installs adb (for the manual steps).
    pub install_dir: String,
    /// platform-tools downloads for this computer (Google, then a mirror).
    pub urls: Vec<String>,
    pub os: &'static str,
}

struct Setup {
    state: Mutex<AdbState>,
    cancel: AtomicBool,
    busy: AtomicBool,
}

static SETUP: LazyLock<Setup> = LazyLock::new(|| {
    let dir = loop_device::adb::loop_platform_tools().unwrap_or_default();
    Setup {
        state: Mutex::new(AdbState {
            phase: "idle".into(),
            install_dir: dir.display().to_string(),
            urls: urls(),
            os: os(),
            ..Default::default()
        }),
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

/// platform-tools-latest = Google's current stable release of adb.
fn urls() -> Vec<String> {
    let f = format!("platform-tools-latest-{}.zip", os());
    vec![
        format!("https://dl.google.com/android/repository/{f}"),
        format!("https://mirrors.cloud.tencent.com/AndroidSDK/{f}"),
    ]
}

/// The app, once a command has run (events go to its window); None in tests.
static APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

fn remember(app: &AppHandle) {
    let _ = APP.set(app.clone());
}

fn update(f: impl FnOnce(&mut AdbState)) -> AdbState {
    let s = {
        let mut st = SETUP.state.lock().unwrap();
        f(&mut st);
        st.clone()
    };
    if let Some(app) = APP.get() {
        let _ = app.emit("loop://adb", &s);
    }
    s
}

/// `adb version` → "1.0.41 (35.0.2-12147458)". None if it doesn't run.
async fn adb_version(p: &Path) -> Option<String> {
    let mut c = tokio::process::Command::new(p);
    c.arg("version")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        c.creation_flags(0x0800_0000);
    }
    let out = tokio::time::timeout(Duration::from_secs(15), c.output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let bridge = text
        .lines()
        .find_map(|l| l.strip_prefix("Android Debug Bridge version "))
        .map(|s| s.trim().to_string());
    let tools = text
        .lines()
        .find_map(|l| l.strip_prefix("Version "))
        .map(|s| s.trim().to_string());
    Some(match (bridge, tools) {
        (Some(b), Some(t)) => format!("{b} ({t})"),
        (Some(b), None) => b,
        _ => text.lines().next().unwrap_or("adb").trim().to_string(),
    })
}

fn source_of(p: &Path, chosen: &str) -> &'static str {
    if loop_device::adb::loop_platform_tools()
        .map(|d| p.starts_with(d))
        .unwrap_or(false)
    {
        "loop"
    } else if !chosen.is_empty() && Path::new(chosen) == p {
        "custom"
    } else {
        "system"
    }
}

/// Look for a working adb and remember it.
pub async fn check(chosen: &str, dismissed: bool) -> AdbState {
    if SETUP.busy.load(Ordering::SeqCst) {
        return SETUP.state.lock().unwrap().clone();
    }
    update(|s| {
        s.phase = "checking".into();
        s.error = None;
        s.failed_step = None;
        s.dismissed = dismissed;
    });
    for p in loop_device::adb::adb_candidates() {
        if !p.is_file() {
            continue;
        }
        if let Some(v) = adb_version(&p).await {
            loop_device::adb::set_adb_path(Some(p.clone()));
            let src = source_of(&p, chosen);
            return update(|s| {
                s.phase = "found".into();
                s.path = Some(p.display().to_string());
                s.version = Some(v);
                s.source = Some(src.into());
            });
        }
    }
    update(|s| {
        s.phase = "missing".into();
        s.path = None;
        s.version = None;
        s.source = None;
    })
}

#[tauri::command]
pub fn loop_adb_state() -> AdbState {
    SETUP.state.lock().unwrap().clone()
}

#[tauri::command]
pub async fn loop_adb_check(app: AppHandle, state: State<'_, AppState>) -> R<AdbState> {
    remember(&app);
    let s = state.engine.settings();
    Ok(check(&s.adb.path, s.adb.dismissed).await)
}

/// Download and install platform-tools in the background (progress via `loop://adb`).
#[tauri::command]
pub fn loop_adb_install(app: AppHandle, state: State<'_, AppState>) -> R<()> {
    remember(&app);
    if SETUP.busy.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    SETUP.cancel.store(false, Ordering::SeqCst);
    let engine = state.engine.clone();
    tauri::async_runtime::spawn(async move {
        let r = install().await;
        SETUP.busy.store(false, Ordering::SeqCst);
        match r {
            Ok(adb) => {
                let path = engine.paths.settings.clone();
                let mut s = engine.settings();
                s.adb.path = adb.display().to_string();
                s.adb.dismissed = false;
                if let Err(e) = loop_core::settings::save(&path, &s) {
                    log::warn!("save adb path: {e:#}");
                }
                check(&s.adb.path, false).await;
                log::info!("adb installed at {}", adb.display());
                // Phones that were waiting for adb.
                engine.reconnect_phones().await;
            }
            Err((step, msg)) => {
                log::warn!("adb install ({step}): {msg}");
                update(|s| {
                    s.phase = if msg == "cancelled" {
                        "missing".into()
                    } else {
                        "error".into()
                    };
                    s.error = (msg != "cancelled").then_some(msg);
                    s.failed_step = Some(step.into());
                    s.downloaded = None;
                    s.total = None;
                });
            }
        }
    });
    Ok(())
}

#[tauri::command]
pub fn loop_adb_cancel() {
    SETUP.cancel.store(true, Ordering::SeqCst);
}

/// Use an adb the user picked (the manual way). Checks it runs first.
#[tauri::command]
pub async fn loop_adb_use(app: AppHandle, state: State<'_, AppState>, path: String) -> R<AdbState> {
    remember(&app);
    let mut p = PathBuf::from(path.trim());
    // A folder (platform-tools) works too.
    if p.is_dir() {
        let exe = if cfg!(windows) { "adb.exe" } else { "adb" };
        p = if p.join(exe).is_file() {
            p.join(exe)
        } else {
            p.join("platform-tools").join(exe)
        };
    }
    if !p.is_file() {
        return Err(format!("{} 不是 adb 文件", p.display()));
    }
    prepare(&p).await;
    if adb_version(&p).await.is_none() {
        return Err(if cfg!(target_os = "macos") {
            "这个 adb 运行不了。若系统提示「无法验证开发者」，到 系统设置 → 隐私与安全性 里点「仍要打开」后再试".into()
        } else {
            "这个 adb 运行不了，换一个试试（要 platform-tools 里的 adb）".into()
        });
    }
    let settings_path = state.engine.paths.settings.clone();
    let mut s = state.engine.settings();
    s.adb.path = p.display().to_string();
    s.adb.dismissed = false;
    loop_core::settings::save(&settings_path, &s).map_err(|e| e.to_string())?;
    loop_device::adb::set_adb_path(Some(p.clone()));
    let st = check(&s.adb.path, false).await;
    state.engine.reconnect_phones().await;
    Ok(st)
}

/// The user closed the dialog (or opened it again from 设置: `false`).
#[tauri::command]
pub fn loop_adb_dismiss(app: AppHandle, state: State<'_, AppState>, dismissed: bool) -> R<()> {
    remember(&app);
    let path = state.engine.paths.settings.clone();
    let mut s = state.engine.settings();
    s.adb.dismissed = dismissed;
    loop_core::settings::save(&path, &s).map_err(|e| e.to_string())?;
    update(|st| st.dismissed = dismissed);
    Ok(())
}

/// Open the folder adb goes into (`~/.loop`), creating it, for the manual steps.
#[tauri::command]
pub fn loop_adb_open_dir(app: AppHandle) -> R<()> {
    use tauri_plugin_opener::OpenerExt;
    let dir = loop_device::adb::loop_platform_tools()
        .and_then(|d| d.parent().map(PathBuf::from))
        .ok_or("找不到用户目录")?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    app.opener()
        .open_path(dir.display().to_string(), None::<&str>)
        .map_err(|e| e.to_string())
}

/// chmod +x and (macOS) drop the quarantine flag so a downloaded adb can run.
async fn prepare(adb: &Path) {
    let _ = adb;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Some(dir) = adb.parent() {
            for f in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                let p = f.path();
                if p.is_file() && p.extension().is_none() {
                    let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755));
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(dir) = adb.parent() {
        let _ = tokio::process::Command::new("/usr/bin/xattr")
            .args(["-dr", "com.apple.quarantine"])
            .arg(dir)
            .output()
            .await;
    }
}

type Step = (&'static str, String);

async fn install() -> Result<PathBuf, Step> {
    let target = loop_device::adb::loop_platform_tools()
        .ok_or(("download", "找不到用户目录".to_string()))?;
    let home = target.parent().unwrap().to_path_buf();
    std::fs::create_dir_all(&home)
        .map_err(|e| ("download", format!("建不了 {}：{e}", home.display())))?;
    let zip = home.join("platform-tools.zip.part");

    // 1. Download (Google first, then the mirror; a second round if the network hiccups).
    let mut last = String::new();
    let mut ok = false;
    let list = urls();
    for (i, url) in list.iter().chain(list.iter()).enumerate() {
        if i >= list.len() {
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
        update(|s| {
            s.phase = "downloading".into();
            s.error = None;
            s.failed_step = None;
            s.downloaded = Some(0);
            s.total = None;
        });
        match download(url, &zip).await {
            Ok(()) => {
                ok = true;
                break;
            }
            Err(e) if e == "cancelled" => {
                let _ = std::fs::remove_file(&zip);
                return Err(("download", e));
            }
            Err(e) => {
                log::warn!("adb download {url}: {e}");
                last = e;
            }
        }
    }
    if !ok {
        let _ = std::fs::remove_file(&zip);
        return Err(("download", format!("下载失败：{last}")));
    }

    // 2. Unpack next to the target, then swap it in.
    update(|s| s.phase = "extracting".into());
    let tmp = home.join(".platform-tools-new");
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| ("extract", e.to_string()))?;
    let r = unzip(&zip, &tmp).await;
    let _ = std::fs::remove_file(&zip);
    r.map_err(|e| ("extract", format!("解压失败：{e}")))?;
    let unpacked = tmp.join("platform-tools");
    let exe = if cfg!(windows) { "adb.exe" } else { "adb" };
    if !unpacked.join(exe).is_file() {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(("extract", "压缩包里没有 adb".into()));
    }
    if target.exists() {
        // An adb server started from the old copy keeps its files busy on Windows.
        let _ = loop_device::adb::run(&["kill-server"]).await;
        if let Err(e) = std::fs::remove_dir_all(&target) {
            let _ = std::fs::remove_dir_all(&tmp);
            return Err((
                "extract",
                format!("替换旧的 {} 失败：{e}", target.display()),
            ));
        }
    }
    std::fs::rename(&unpacked, &target)
        .map_err(|e| ("extract", format!("放到 {} 失败：{e}", target.display())))?;
    let _ = std::fs::remove_dir_all(&tmp);

    // 3. It must run.
    update(|s| s.phase = "verifying".into());
    let adb = target.join(exe);
    prepare(&adb).await;
    if adb_version(&adb).await.is_none() {
        return Err(("verify", "装好了但运行不了 adb".into()));
    }
    loop_device::adb::set_adb_path(Some(adb.clone()));
    Ok(adb)
}

async fn download(url: &str, to: &Path) -> Result<(), String> {
    use futures_util::StreamExt;
    use tokio::io::AsyncWriteExt;
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    let res = client
        .get(url)
        .header("User-Agent", "Loop")
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                "连接超时".into()
            } else {
                chain(&e)
            }
        })?;
    if !res.status().is_success() {
        return Err(format!("HTTP {}", res.status().as_u16()));
    }
    let total = res.content_length();
    update(|s| s.total = total);
    let mut f = tokio::fs::File::create(to)
        .await
        .map_err(|e| e.to_string())?;
    let mut got: u64 = 0;
    let mut last_emit = std::time::Instant::now();
    let mut body = res.bytes_stream();
    while let Some(chunk) = body.next().await {
        if SETUP.cancel.load(Ordering::SeqCst) {
            return Err("cancelled".into());
        }
        let chunk = chunk.map_err(|e| {
            if e.is_timeout() {
                "下载中断（超时）".into()
            } else {
                format!("下载中断：{}", chain(&e))
            }
        })?;
        f.write_all(&chunk).await.map_err(|e| e.to_string())?;
        got += chunk.len() as u64;
        if last_emit.elapsed() > Duration::from_millis(200) {
            last_emit = std::time::Instant::now();
            update(|s| s.downloaded = Some(got));
        }
    }
    f.flush().await.map_err(|e| e.to_string())?;
    if let Some(t) = total
        && got != t
    {
        return Err(format!("只下载了 {got} / {t} 字节"));
    }
    if got < 1_000_000 {
        return Err("下载的文件不完整".into());
    }
    update(|s| s.downloaded = Some(got));
    Ok(())
}

/// An error with its causes ("error sending request: … : certificate …").
fn chain(e: &dyn std::error::Error) -> String {
    let mut s = e.to_string();
    let mut cur = e.source();
    while let Some(c) = cur {
        let t = c.to_string();
        if !s.contains(&t) {
            s.push('：');
            s.push_str(&t);
        }
        cur = c.source();
    }
    s
}

/// Unzip with what the system has: ditto (macOS), tar (Windows 10+), unzip; PowerShell last.
async fn unzip(zip: &Path, dest: &Path) -> Result<(), String> {
    let mut tries: Vec<(String, Vec<String>)> = vec![];
    let z = zip.display().to_string();
    let d = dest.display().to_string();
    if cfg!(target_os = "macos") {
        tries.push((
            "/usr/bin/ditto".into(),
            vec!["-x".into(), "-k".into(), z.clone(), d.clone()],
        ));
    }
    if cfg!(windows) {
        let sys = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        tries.push((
            format!("{sys}\\System32\\tar.exe"),
            vec!["-xf".into(), z.clone(), "-C".into(), d.clone()],
        ));
        tries.push((
            "powershell".into(),
            vec![
                "-NoProfile".into(),
                "-Command".into(),
                format!("Expand-Archive -LiteralPath '{z}' -DestinationPath '{d}' -Force"),
            ],
        ));
    } else {
        tries.push((
            "unzip".into(),
            vec!["-q".into(), "-o".into(), z.clone(), "-d".into(), d.clone()],
        ));
    }
    let mut last = String::new();
    for (prog, args) in tries {
        let mut c = tokio::process::Command::new(&prog);
        c.args(&args)
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            c.creation_flags(0x0800_0000);
        }
        match tokio::time::timeout(Duration::from_secs(120), c.output()).await {
            Ok(Ok(o)) if o.status.success() => return Ok(()),
            Ok(Ok(o)) => last = format!("{prog}: {}", String::from_utf8_lossy(&o.stderr).trim()),
            Ok(Err(e)) => last = format!("{prog}: {e}"),
            Err(_) => last = format!("{prog}: 超时"),
        }
    }
    Err(last)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Real download (~16 MB) into a temporary HOME: `cargo test -p echo-hand adb_setup -- --ignored`.
    #[tokio::test]
    #[ignore]
    async fn installs_platform_tools_into_a_fresh_home() {
        let home = std::env::temp_dir().join(format!("loop-adb-home-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        // Only this (ignored, run on its own) test touches HOME.
        unsafe {
            std::env::set_var("HOME", &home);
            std::env::set_var("USERPROFILE", &home);
        }
        let adb = install().await.expect("install");
        assert!(
            adb.starts_with(home.join(".loop/platform-tools")),
            "{}",
            adb.display()
        );
        let v = adb_version(&adb).await.expect("adb runs");
        println!("installed adb {v} at {}", adb.display());
        // Installing again replaces it in place.
        let again = install().await.expect("reinstall");
        assert_eq!(again, adb);
        assert!(!home.join(".loop/platform-tools.zip.part").exists());
        assert!(!home.join(".loop/.platform-tools-new").exists());
        let st = check("", false).await;
        assert_eq!(st.phase, "found");
        std::fs::remove_dir_all(&home).ok();
    }
}
