//! In-app updates (no user action beyond one confirmation).
//!
//! - **Where to look**: users in mainland China check Gitee, everyone else GitHub. The country
//!   comes from a small geo-IP lookup of this computer's public IP (not the phones'); if that
//!   fails, the system time zone decides. The other source is always tried as a fallback.
//! - **When**: shortly after launch, then twice a day (every 12 h), plus 设置 →「检查更新」.
//! - **Flow**: new version → the UI shows a dialog → the user confirms → the package is
//!   downloaded in the background (signature checked) → installed silently once Loop is idle
//!   (no skill running on any phone, nobody taking over a phone) → Loop restarts.
//!
//! The release manifests (`latest.json`) live in public release repositories; the source
//! repositories stay private. Packages are signed with the key in `~/.loop-keys` (CI secret
//! `TAURI_SIGNING_PRIVATE_KEY`); the public key is compiled in below.

use crate::engine::Engine;
use serde::Serialize;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Url};
use tauri_plugin_updater::{Update, UpdaterExt};

const PUBKEY: &str = include_str!("../updater.pub");
const GITHUB: &str = "https://github.com/lei-q/loop-releases/releases/latest/download/latest.json";
const GITEE: &str = "https://gitee.com/callfans/loop-releases/raw/master/latest.json";
const CHECK_EVERY: Duration = Duration::from_secs(12 * 3600);

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpdateState {
    /// idle | checking | available | downloading | ready | installing | latest | error
    pub phase: String,
    pub current: String,
    pub version: Option<String>,
    pub notes: Option<String>,
    /// gitee | github
    pub source: Option<String>,
    pub progress: Option<f64>,
    /// Bytes downloaded / total (for "12.3 / 28.0 MB").
    pub downloaded: Option<u64>,
    pub total: Option<u64>,
    pub error: Option<String>,
    pub checked_at: Option<i64>,
    /// Downloaded and confirmed, but waiting: what for (a phone busy, a phone taken over).
    pub waiting: Option<String>,
}

#[derive(Default)]
pub struct Updates {
    state: Mutex<UpdateState>,
    pending: Mutex<Option<Update>>,
    bytes: Mutex<Option<Vec<u8>>>,
    /// The user confirmed: install as soon as Loop is idle.
    confirmed: std::sync::atomic::AtomicBool,
    /// Set by 取消 while downloading; the download loop stops at the next chunk.
    cancel: std::sync::atomic::AtomicBool,
}

impl Updates {
    pub fn state(&self) -> UpdateState {
        self.state.lock().unwrap().clone()
    }
    fn set(&self, app: &AppHandle, f: impl FnOnce(&mut UpdateState)) {
        let s = {
            let mut g = self.state.lock().unwrap();
            f(&mut g);
            g.clone()
        };
        let _ = app.emit("loop://update", s);
    }
}

/// True when this computer appears to be in mainland China.
async fn in_china() -> bool {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build();
    if let Ok(c) = client {
        // Two independent lookups; first answer wins.
        for (url, key) in [
            ("https://ipinfo.io/json", "country"),
            ("https://api.ip.sb/geoip", "country_code"),
        ] {
            if let Ok(r) = c.get(url).header("User-Agent", "Loop").send().await {
                if let Ok(v) = r.json::<serde_json::Value>().await {
                    if let Some(cc) = v[key].as_str() {
                        log::info!("update source by IP country {cc}");
                        return cc.eq_ignore_ascii_case("CN");
                    }
                }
            }
        }
    }
    // No network answer: use the time zone (UTC+8 and a Chinese locale → China).
    let off = chrono::Local::now().offset().local_minus_utc();
    let lang = std::env::var("LANG").unwrap_or_default();
    off == 8 * 3600 && (lang.is_empty() || lang.starts_with("zh"))
}

fn endpoints(china: bool) -> Vec<(&'static str, Url)> {
    // `LOOP_UPDATE_URL` overrides both (testing a release build against a local manifest).
    if let Ok(u) = std::env::var("LOOP_UPDATE_URL") {
        if let Ok(u) = Url::parse(&u) {
            return vec![("test", u)];
        }
    }
    let g = ("gitee", Url::parse(GITEE).unwrap());
    let h = ("github", Url::parse(GITHUB).unwrap());
    if china { vec![g, h] } else { vec![h, g] }
}

/// Check now. Emits `loop://update` with the new state; the UI shows the dialog.
pub async fn check(app: &AppHandle) -> UpdateState {
    let up = app.state::<Arc<Updates>>().inner().clone();
    if matches!(
        up.state().phase.as_str(),
        "downloading" | "ready" | "installing"
    ) {
        return up.state();
    }
    up.set(app, |s| {
        s.phase = "checking".into();
        s.error = None;
    });
    let china = in_china().await;
    let mut last_err = None;
    for (name, url) in endpoints(china) {
        let updater = app
            .updater_builder()
            .pubkey(PUBKEY.trim())
            .endpoints(vec![url])
            .and_then(|b| b.timeout(Duration::from_secs(60)).build());
        let res = match updater {
            Ok(u) => u.check().await,
            Err(e) => Err(e),
        };
        match res {
            Ok(Some(u)) => {
                log::info!("update {} available from {name}", u.version);
                let (v, notes) = (u.version.clone(), u.body.clone());
                *up.pending.lock().unwrap() = Some(u);
                up.set(app, |s| {
                    s.phase = "available".into();
                    s.version = Some(v);
                    s.notes = notes;
                    s.source = Some(name.into());
                    s.checked_at = Some(loop_core::runlog::now_ms());
                });
                return up.state();
            }
            Ok(None) => {
                up.set(app, |s| {
                    s.phase = "latest".into();
                    s.source = Some(name.into());
                    s.checked_at = Some(loop_core::runlog::now_ms());
                });
                return up.state();
            }
            Err(e) => {
                log::warn!("update check via {name}: {e}");
                last_err = Some(format!("{e}"));
            }
        }
    }
    up.set(app, |s| {
        s.phase = "error".into();
        s.error = last_err;
        s.checked_at = Some(loop_core::runlog::now_ms());
    });
    up.state()
}

/// The user said yes: download now, install when idle.
pub async fn confirm(app: AppHandle) -> Result<(), String> {
    let up = app.state::<Arc<Updates>>().inner().clone();
    let Some(u) = up.pending.lock().unwrap().clone() else {
        return Err("没有待安装的新版本".into());
    };
    up.confirmed
        .store(true, std::sync::atomic::Ordering::SeqCst);
    if up.bytes.lock().unwrap().is_some() {
        return Ok(());
    }
    up.cancel.store(false, std::sync::atomic::Ordering::SeqCst);
    up.set(&app, |s| {
        s.phase = "downloading".into();
        s.progress = Some(0.0);
        s.downloaded = Some(0);
        s.total = None;
        s.error = None;
    });
    let mut got = 0u64;
    let a2 = app.clone();
    let u2 = up.clone();
    let mut last = std::time::Instant::now() - Duration::from_secs(1);
    // The updater has no cancel hook: race the download against the 取消 flag.
    let dl = u.download(
        move |n, total| {
            got += n as u64;
            // At most ~5 updates a second (smooth bar, no event flood).
            if last.elapsed() >= Duration::from_millis(200) || total.is_some_and(|t| got >= t) {
                last = std::time::Instant::now();
                u2.set(&a2, |s| {
                    s.downloaded = Some(got);
                    s.total = total;
                    s.progress = total.map(|t| (got as f64 / t.max(1) as f64).min(1.0));
                });
            }
        },
        || {},
    );
    let up3 = up.clone();
    let cancelled = async move {
        while !up3.cancel.load(std::sync::atomic::Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    };
    let res = tokio::select! {
        r = dl => r,
        _ = cancelled => {
            up.confirmed.store(false, std::sync::atomic::Ordering::SeqCst);
            up.set(&app, |s| {
                s.phase = "available".into();
                s.progress = None;
                s.downloaded = None;
                s.total = None;
                s.error = None;
            });
            return Err("已取消".into());
        }
    };
    match res {
        Ok(bytes) => {
            *up.bytes.lock().unwrap() = Some(bytes);
            up.set(&app, |s| {
                s.phase = "ready".into();
                s.progress = Some(1.0);
            });
            Ok(())
        }
        Err(e) => {
            up.confirmed
                .store(false, std::sync::atomic::Ordering::SeqCst);
            up.set(&app, |s| {
                s.phase = "available".into();
                s.error = Some(format!("下载失败：{e}"));
            });
            Err(format!("{e}"))
        }
    }
}

/// What keeps Loop from being idle (None = idle): a skill running on a phone, or a phone the
/// user has taken over. Waiting (queued) work doesn't count: it resumes after the restart.
fn busy(engine: &Engine) -> Option<String> {
    let phones = loop_core::view::phones(&engine.store).unwrap_or_default();
    let mut why = vec![];
    for p in &phones {
        if engine.orch.takeover(&p.id).is_held() {
            why.push(format!("你正在接管「{}」，交还后安装", p.name));
        } else if let Some(r) = &p.running {
            why.push(format!("「{}」正在{}，做完就安装", p.name, r));
        }
    }
    (!why.is_empty()).then(|| why.join("；"))
}

fn install(app: &AppHandle) {
    let up = app.state::<Arc<Updates>>().inner().clone();
    let (Some(u), Some(bytes)) = (
        up.pending.lock().unwrap().clone(),
        up.bytes.lock().unwrap().take(),
    ) else {
        return;
    };
    up.set(app, |s| s.phase = "installing".into());
    log::info!("installing update {}", u.version);
    // Stop the phones' work cleanly first (runs left mid-way are resumed after restart).
    if let Some(st) = app.try_state::<crate::commands::AppState>() {
        st.engine
            .stop
            .store(true, std::sync::atomic::Ordering::SeqCst);
        st.mgr.stop_all();
    }
    // Windows: the installer runs quietly and restarts Loop itself.
    match u.install(&bytes) {
        Ok(()) => relaunch(app),
        Err(e) => {
            log::error!("update install failed: {e}");
            up.set(app, |s| {
                s.phase = "error".into();
                s.error = Some(format!("安装失败：{e}"));
            });
        }
    }
}

/// Start the newly installed Loop and quit this one. (Tauri's own restart, called from a
/// background thread, exits without starting the new app on macOS.) On Windows the quiet
/// installer has already closed Loop and restarts it itself.
fn relaunch(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    use std::os::unix::process::CommandExt;
    #[cfg(target_os = "macos")]
    if let Some(bundle) = std::env::current_exe()
        .ok()
        .and_then(|p| p.ancestors().nth(3).map(|b| b.to_path_buf()))
    {
        // A detached shell (own session, so it outlives this process) waits for Loop to exit,
        // then opens the updated bundle.
        log::info!("relaunching {}", bundle.display());
        let r = std::process::Command::new("/usr/bin/nohup")
            .args(["/bin/sh", "-c", "sleep 2; exec /usr/bin/open -n \"$0\""])
            .arg(&bundle)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .process_group(0)
            .spawn();
        if let Err(e) = r {
            log::error!("relaunch {}: {e}", bundle.display());
        }
    }
    app.exit(0);
}

/// Background loop: check after launch and every 12 h; install a confirmed download when idle.
pub fn start(app: AppHandle, engine: Arc<Engine>) {
    // TLS for the geo-IP lookup and the updater (both use rustls without a built-in provider).
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let up = Arc::new(Updates::default());
    up.state.lock().unwrap().current = app.package_info().version.to_string();
    up.state.lock().unwrap().phase = "idle".into();
    app.manage(up.clone());
    if cfg!(debug_assertions) {
        return; // development builds are never replaced
    }
    let first = std::env::var("LOOP_UPDATE_FIRST_CHECK_SECS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(60);
    let a = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(first)).await;
        let mut next = std::time::Instant::now();
        loop {
            if std::time::Instant::now() >= next {
                let st = check(&a).await;
                // Test hook (with LOOP_UPDATE_URL only): accept the update without the dialog.
                if st.phase == "available"
                    && std::env::var("LOOP_UPDATE_AUTOCONFIRM").is_ok()
                    && std::env::var("LOOP_UPDATE_URL").is_ok()
                {
                    let _ = confirm(a.clone()).await;
                }
                next = std::time::Instant::now() + CHECK_EVERY;
            }
            if up.confirmed.load(std::sync::atomic::Ordering::SeqCst)
                && up.bytes.lock().unwrap().is_some()
            {
                // Wait for a quiet moment (checked every 30 s), saying what it waits for.
                match busy(&engine) {
                    None => install(&a),
                    Some(why) => {
                        if up.state().waiting.as_deref() != Some(why.as_str()) {
                            up.set(&a, |s| s.waiting = Some(why));
                        }
                    }
                }
            }
            tokio::time::sleep(Duration::from_secs(30)).await;
        }
    });
}

#[tauri::command]
pub async fn loop_update_check(app: AppHandle) -> Result<UpdateState, String> {
    Ok(check(&app).await)
}

#[tauri::command]
pub async fn loop_update_confirm(app: AppHandle) -> Result<(), String> {
    confirm(app).await
}

/// 取消: stop the download (or drop a finished one that waits for idle).
#[tauri::command]
pub fn loop_update_cancel(app: AppHandle) {
    let up = app.state::<Arc<Updates>>().inner().clone();
    up.cancel.store(true, std::sync::atomic::Ordering::SeqCst);
    up.confirmed
        .store(false, std::sync::atomic::Ordering::SeqCst);
    if up.bytes.lock().unwrap().take().is_some() {
        up.set(&app, |s| {
            s.phase = "available".into();
            s.progress = None;
            s.downloaded = None;
            s.total = None;
        });
    }
}

/// 现在安装: don't wait for a quiet moment. Work in progress stops and resumes from its last
/// safe point after the restart; a phone being taken over is handed back.
#[tauri::command]
pub fn loop_update_now(app: AppHandle) -> Result<(), String> {
    let up = app.state::<Arc<Updates>>().inner().clone();
    if up.bytes.lock().unwrap().is_none() {
        return Err("新版本还没下载完".into());
    }
    up.confirmed
        .store(true, std::sync::atomic::Ordering::SeqCst);
    install(&app);
    Ok(())
}

#[tauri::command]
pub fn loop_update_state(app: AppHandle) -> UpdateState {
    app.state::<Arc<Updates>>().state()
}
