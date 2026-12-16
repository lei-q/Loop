//! Tauri commands: thin wrappers over `loop-device` and `loop-core`.
use base64::Engine;
use futures_util::future::join_all;
use loop_core::{Store, devices::DeviceMeta};
use loop_device::adb;
use loop_device::device::{ActResult, Action, Device, DeviceInfo, Observation, ObserveMode};
use loop_device::scrcpy::SessionManager;
use serde::Serialize;
use std::sync::Arc;
use tauri::State;

#[derive(Clone)]
pub struct AppState {
    pub mgr: Arc<SessionManager>,
    pub store: Arc<Store>,
    pub engine: Arc<crate::engine::Engine>,
    pub ws_port: u16,
    pub ws_token: String,
    /// The phone whose sound plays on this computer (one at a time).
    pub audio: Arc<loop_device::audio::AudioPlayer>,
    /// The Loop 账号 (fast-sso): login, credits, the Loop 官方 key.
    pub account: Arc<crate::account::Account>,
}

type CmdResult<T> = Result<T, String>;

fn err(e: anyhow::Error) -> String {
    format!("{e:#}")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfig {
    port: u16,
    token: String,
}

#[tauri::command]
pub fn server_config(state: State<'_, AppState>) -> ServerConfig {
    ServerConfig {
        port: state.ws_port,
        token: state.ws_token.clone(),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceView {
    #[serde(flatten)]
    meta: DeviceMeta,
    state: String,
    model: Option<String>,
    transport: String,
    online: bool,
    mirroring: bool,
}

/// Connected devices merged with stored metadata. Known-but-absent devices are listed offline,
/// so a phone that dropped off the USB hub stays visible in its group.
#[tauri::command]
pub async fn list_devices(state: State<'_, AppState>) -> CmdResult<Vec<DeviceView>> {
    let live = adb::list_devices().await.map_err(err)?;
    let mut metas = state.store.device_metas().map_err(err)?;
    let active = state.mgr.active_serials();
    let mut out: Vec<DeviceView> = live
        .into_iter()
        .map(|d| {
            let meta = metas.remove(&d.serial).unwrap_or_else(|| DeviceMeta {
                serial: d.serial.clone(),
                ..Default::default()
            });
            DeviceView {
                online: d.state == "device",
                mirroring: active.contains(&d.serial),
                meta,
                state: d.state,
                model: d.model,
                transport: d.transport,
            }
        })
        .collect();
    out.extend(metas.into_values().map(|meta| {
        DeviceView {
            transport: if meta.serial.contains(':') {
                "tcp"
            } else {
                "usb"
            }
            .into(),
            meta,
            state: "absent".into(),
            model: None,
            online: false,
            mirroring: false,
        }
    }));
    out.sort_by(|a, b| {
        (
            &a.meta.group_name,
            a.meta.alias.is_empty(),
            &a.meta.alias,
            &a.meta.serial,
        )
            .cmp(&(
                &b.meta.group_name,
                b.meta.alias.is_empty(),
                &b.meta.alias,
                &b.meta.serial,
            ))
    });
    Ok(out)
}

#[tauri::command]
pub fn save_device_meta(state: State<'_, AppState>, meta: DeviceMeta) -> CmdResult<()> {
    state.store.upsert_device_meta(&meta).map_err(err)
}

#[tauri::command]
pub fn forget_device(state: State<'_, AppState>, serial: String) -> CmdResult<()> {
    state.mgr.stop(&serial);
    state.store.delete_device_meta(&serial).map_err(err)
}

/// Connect a WiFi/remote/cloud-phone adb address and remember it for auto-reconnect.
#[tauri::command]
pub async fn connect_remote(state: State<'_, AppState>, addr: String) -> CmdResult<String> {
    let addr = addr.trim().to_string();
    let addr = if addr.contains(':') {
        addr
    } else {
        format!("{addr}:5555")
    };
    let msg = adb::connect(&addr).await.map_err(err)?;
    remember_remote(&state, &addr)?;
    Ok(msg)
}

fn remember_remote(state: &AppState, addr: &str) -> CmdResult<()> {
    let mut meta = state
        .store
        .device_metas()
        .map_err(err)?
        .remove(addr)
        .unwrap_or_else(|| DeviceMeta {
            serial: addr.to_string(),
            ..Default::default()
        });
    meta.remote_addr = Some(addr.to_string());
    state.store.upsert_device_meta(&meta).map_err(err)
}

#[tauri::command]
pub async fn disconnect_remote(addr: String) -> CmdResult<String> {
    adb::disconnect(&addr).await.map_err(err)
}

/// Switch a USB device to WiFi adb. Copies its alias/group to the new tcp serial.
#[tauri::command]
pub async fn enable_wifi(state: State<'_, AppState>, serial: String) -> CmdResult<String> {
    let addr = adb::enable_wifi(&serial).await.map_err(err)?;
    let metas = state.store.device_metas().map_err(err)?;
    if let Some(old) = metas.get(&serial) {
        let mut m = old.clone();
        m.serial = addr.clone();
        m.remote_addr = Some(addr.clone());
        if !m.alias.is_empty() {
            m.alias = format!("{} (WiFi)", m.alias);
        }
        state.store.upsert_device_meta(&m).map_err(err)?;
    } else {
        remember_remote(&state, &addr)?;
    }
    Ok(addr)
}

#[tauri::command]
pub fn stop_mirror(state: State<'_, AppState>, serial: String) {
    state.mgr.stop(&serial);
}

#[tauri::command]
pub fn set_mirror_options(state: State<'_, AppState>, max_size: u32, bit_rate: u32, max_fps: u32) {
    let mut o = state.mgr.options.lock().unwrap();
    o.max_size = max_size.clamp(240, 2560);
    o.bit_rate = bit_rate.clamp(200_000, 20_000_000);
    o.max_fps = max_fps.clamp(1, 60);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchResult {
    serial: String,
    ok: bool,
    output: String,
}

async fn for_each<F, Fut>(serials: Vec<String>, f: F) -> Vec<BatchResult>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<String>>,
{
    // adb itself serialises per device; run devices in parallel.
    join_all(serials.into_iter().map(|s| {
        let fut = f(s.clone());
        async move {
            match fut.await {
                Ok(o) => BatchResult {
                    serial: s,
                    ok: true,
                    output: o.trim().to_string(),
                },
                Err(e) => BatchResult {
                    serial: s,
                    ok: false,
                    output: format!("{e:#}"),
                },
            }
        }
    }))
    .await
}

#[tauri::command]
pub async fn batch_shell(serials: Vec<String>, command: String) -> Vec<BatchResult> {
    for_each(serials, |s| {
        let c = command.clone();
        async move { adb::run_serial(&s, &["shell", &c]).await }
    })
    .await
}

#[tauri::command]
pub async fn batch_install(serials: Vec<String>, apk: String) -> Vec<BatchResult> {
    for_each(serials, |s| {
        let apk = apk.clone();
        async move { adb::run_serial(&s, &["install", "-r", "-g", &apk]).await }
    })
    .await
}

/// Push a file and trigger a media scan so it shows up in gallery/upload pickers.
#[tauri::command]
pub async fn batch_push(
    serials: Vec<String>,
    local: String,
    remote_dir: String,
) -> Vec<BatchResult> {
    for_each(serials, |s| {
        let local = local.clone();
        let dir = remote_dir.trim_end_matches('/').to_string();
        async move {
            let name = std::path::Path::new(&local)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| "file".into());
            let remote = format!("{dir}/{name}");
            let out = adb::run_serial(&s, &["push", &local, &remote]).await?;
            let uri = format!("file://{remote}");
            let _ = adb::run_serial(
                &s,
                &[
                    "shell",
                    "am",
                    "broadcast",
                    "-a",
                    "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
                    "-d",
                    &uri,
                ],
            )
            .await;
            Ok(out)
        }
    })
    .await
}

#[tauri::command]
pub async fn batch_reboot(
    state: State<'_, AppState>,
    serials: Vec<String>,
) -> CmdResult<Vec<BatchResult>> {
    for s in &serials {
        state.mgr.stop(s);
    }
    Ok(for_each(serials, |s| async move {
        adb::run_serial(&s, &["reboot"]).await
    })
    .await)
}

/// Start an app by package name on many devices (resolves the launcher activity via monkey).
#[tauri::command]
pub async fn batch_launch(serials: Vec<String>, package: String) -> Vec<BatchResult> {
    for_each(serials, |s| {
        let p = package.clone();
        async move {
            adb::run_serial(
                &s,
                &[
                    "shell",
                    "monkey",
                    "-p",
                    &p,
                    "-c",
                    "android.intent.category.LAUNCHER",
                    "1",
                ],
            )
            .await
        }
    })
    .await
}

#[tauri::command]
pub fn adb_location() -> String {
    adb::adb_path().display().to_string()
}

// ---- observe / act (W0 developer page) -------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObserveView {
    #[serde(flatten)]
    obs: Observation,
    /// PNG as base64, so the page can show it with a data URL.
    screenshot_b64: Option<String>,
    /// Compact text form of the UI tree (what a model would see).
    tree_lines: Option<String>,
}

#[tauri::command]
pub async fn observe(
    state: State<'_, AppState>,
    serial: String,
    mode: Option<ObserveMode>,
) -> CmdResult<ObserveView> {
    let obs = Device::new(serial, state.mgr.clone())
        .observe(mode.unwrap_or_default())
        .await;
    let screenshot_b64 = obs
        .screenshot
        .as_ref()
        .map(|p| base64::engine::general_purpose::STANDARD.encode(p));
    let tree_lines = obs.tree.as_ref().map(|t| t.to_lines());
    Ok(ObserveView {
        obs,
        screenshot_b64,
        tree_lines,
    })
}

#[tauri::command]
pub async fn act(
    state: State<'_, AppState>,
    serial: String,
    action: Action,
) -> CmdResult<ActResult> {
    Device::new(serial, state.mgr.clone())
        .act(&action)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn device_info(state: State<'_, AppState>, serial: String) -> CmdResult<DeviceInfo> {
    Device::new(serial, state.mgr.clone())
        .info()
        .await
        .map_err(err)
}

// ---- skills (W1 developer page) ----

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillRunView {
    run_id: String,
    outcome: loop_core::runtime::Outcome,
    trace: Vec<loop_core::runlog::TraceStep>,
}

/// Run a skill YAML file on one phone through the gateway. Vision fallback is off here until
/// the agent process is bundled; use `loopd run --agent` for that in W1.
#[tauri::command]
pub async fn run_skill(
    state: State<'_, AppState>,
    serial: String,
    path: String,
) -> CmdResult<SkillRunView> {
    use loop_core::agent::NoAgent;
    use loop_core::gateway::{Gateway, Takeover};
    use loop_core::runlog::{NewRun, RunLog, trace};
    use loop_core::runtime::{RunOptions, Runtime, extra_human_only};
    use loop_core::skill::Skill;

    let skill = Skill::load(std::path::Path::new(&path)).map_err(err)?;
    state.store.ensure_dev_phone(&serial).map_err(err)?;
    let dev = Device::new(serial.clone(), state.mgr.clone());
    let gw = Gateway::new(
        dev,
        Takeover::default(),
        skill.commit_buttons(),
        extra_human_only(&skill),
    );
    let log = RunLog::start(
        &state.store,
        NewRun {
            phone_id: &serial,
            account_id: None,
            job_id: None,
            skill_id: &skill.id,
            skill_version: skill.version,
            priority: 0,
        },
        None,
    )
    .map_err(err)?;
    let run_id = log.run_id.clone();
    let outcome = Runtime::new(
        &gw,
        &NoAgent,
        log,
        &skill,
        RunOptions {
            phone_id: serial,
            ..Default::default()
        },
    )
    .run()
    .await;
    let trace = trace(&state.store, &run_id).map_err(err)?;
    Ok(SkillRunView {
        run_id,
        outcome,
        trace,
    })
}
