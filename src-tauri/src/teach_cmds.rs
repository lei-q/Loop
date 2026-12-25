//! 示范给它看: record what the user does on one phone, then save it as a skill.
//!
//! One recording at a time. Starting takes the phone over (Loop pauses on it). A background task
//! keeps the latest uiautomator dump: it waits ~0.7 s after each gesture for the screen to
//! settle, then reads it again, so every gesture is matched against the screen the user saw.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use loop_core::teach::{Recording, TaughtStep, TeachEvent};
use loop_core::view;
use loop_device::device::Device;
use loop_device::uitree::UiTree;
use serde::Serialize;
use tauri::State;

use crate::commands::AppState;

type R<T> = Result<T, String>;

const SETTLE: Duration = Duration::from_millis(700);
const IDLE: Duration = Duration::from_millis(1500);

struct Session {
    phone_id: String,
    serial: String,
    rec: Recording,
    tree: Option<UiTree>,
    /// Gestures so far, and how many had happened when the kept dump was started.
    events: u64,
    tree_events: u64,
    last_event: Instant,
    stop: Arc<AtomicBool>,
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeachState {
    phone_id: Option<String>,
    serial: Option<String>,
    start_package: Option<String>,
    steps: Vec<TaughtStep>,
    /// The screen has been read since the last gesture (the next one will be matched for sure).
    ready: bool,
}

fn snapshot(s: &Option<Session>) -> TeachState {
    match s {
        Some(s) => TeachState {
            phone_id: Some(s.phone_id.clone()),
            serial: Some(s.serial.clone()),
            start_package: s.rec.start_package.clone(),
            steps: s.rec.steps.clone(),
            ready: s.tree.is_some() && s.tree_events == s.events,
        },
        None => TeachState {
            phone_id: None,
            serial: None,
            start_package: None,
            steps: vec![],
            ready: false,
        },
    }
}

fn serial_of(state: &AppState, phone_id: &str) -> R<(String, bool)> {
    let p = view::phones(&state.engine.store)
        .map_err(|e| format!("{e:#}"))?
        .into_iter()
        .find(|p| p.id == phone_id)
        .ok_or("没有这部手机")?;
    Ok((p.serial, p.cloud.is_some()))
}

/// Start recording on a phone: take it over and read its screen.
#[tauri::command]
pub async fn loop_teach_start(state: State<'_, AppState>, phone_id: String, expected_app: Option<String>) -> R<TeachState> {
    start_recording(&state, phone_id, expected_app.as_deref()).await
}

/// `loop_teach_start` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn teach_start_impl(state: &AppState, phone_id: String) -> R<TeachState> {
    start_recording(state, phone_id, None).await
}

async fn start_recording(state: &AppState, phone_id: String, expected_app: Option<&str>) -> R<TeachState> {
    static START: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _start = START.try_lock().map_err(|_| "正在准备示范")?;
    let (serial, cloud) = serial_of(state, &phone_id)?;
    if cloud {
        return Err("云手机暂时不能示范：这一版只支持 USB / 无线连接的手机".into());
    }
    let held = state.engine.orch.takeover(&phone_id).is_held();
    // Showing Loop how takes the phone, as this window.
    crate::takeover::set(
        &state.engine,
        &phone_id,
        &crate::takeover::Client::desktop(),
        true,
        false,
    )?;
    let dev = Device::new(serial.clone(), state.mgr.clone());
    let observed = dev.observe(loop_device::device::ObserveMode::Tree).await;
    let first = match observed.tree {
        Some(tree) if expected_app.is_none_or(|app| tree.package() == Some(app) &&
            observed.foreground.as_deref().and_then(|s| s.split('/').next()) == Some(app)) => tree,
        other => {
            if !held { let _ = crate::takeover::end_setup(&state.engine, &phone_id); }
            return Err(if other.is_some() { "请先在所选手机上打开这个应用，再开始示范" }
                else { "读不到手机屏幕，请检查连接后再开始示范" }.into());
        }
    };
    let stop = Arc::new(AtomicBool::new(false));
    {
        let mut g = SESSION.lock().unwrap();
        if let Some(old) = g.take() { old.stop.store(true, Ordering::Relaxed); }
        *g = Some(Session {
            phone_id: phone_id.clone(),
            serial: serial.clone(),
            rec: Recording::new(Some(&first)),
            tree: Some(first),
            events: 0,
            tree_events: 0,
            last_event: Instant::now(),
            stop: stop.clone(),
        });
    }
    tauri::async_runtime::spawn(watch(dev, stop));
    Ok(snapshot(&SESSION.lock().unwrap()))
}

/// Keep the latest screen while recording: ~0.7 s after each gesture, and every 1.5 s when idle.
async fn watch(dev: Device, stop: Arc<AtomicBool>) {
    let mut seen = 0u64;
    let mut last_dump = Instant::now();
    loop {
        let (events, since) = match SESSION
            .lock()
            .unwrap()
            .as_ref()
            .filter(|s| Arc::ptr_eq(&s.stop, &stop))
        {
            Some(s) if !stop.load(Ordering::Relaxed) => (s.events, s.last_event.elapsed()),
            _ => return,
        };
        if since < SETTLE {
            tokio::time::sleep(SETTLE - since).await;
            continue;
        }
        if events == seen && last_dump.elapsed() < IDLE {
            tokio::time::sleep(Duration::from_millis(150)).await;
            continue;
        }
        let r = dev.ui_dump().await;
        last_dump = Instant::now();
        match r {
            Ok(t) => {
                if let Some(s) = SESSION
                    .lock()
                    .unwrap()
                    .as_mut()
                    .filter(|s| Arc::ptr_eq(&s.stop, &stop))
                {
                    // A gesture made while dumping: this screen may be from before it, so it
                    // only counts as fresh for the gestures that came before the dump started.
                    s.rec.seen(&t);
                    s.tree = Some(t);
                    s.tree_events = events;
                }
                seen = events;
            }
            Err(e) => {
                log::debug!("teach dump: {e:#}");
                tokio::time::sleep(Duration::from_millis(400)).await;
            }
        }
    }
}

/// One gesture the user made on the mirrored screen (the UI sends it alongside the touch).
#[tauri::command]
pub fn loop_teach_event(event: TeachEvent) -> R<TeachState> {
    teach_event_impl(event)
}

/// `loop_teach_event` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn teach_event_impl(event: TeachEvent) -> R<TeachState> {
    let mut g = SESSION.lock().unwrap();
    let Some(s) = g.as_mut() else {
        return Err("没有在示范".into());
    };
    let fresh = s.tree_events == s.events;
    let Session { rec, tree, .. } = s;
    rec.push(&event, tree.as_ref(), fresh);
    // Typing doesn't move the screen; taps, swipes and keys do.
    if !matches!(event, TeachEvent::Text { .. }) {
        s.events += 1;
        s.last_event = Instant::now();
    }
    Ok(snapshot(&g))
}

#[tauri::command]
pub fn loop_teach_undo() -> R<TeachState> {
    teach_undo_impl()
}

/// `loop_teach_undo` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn teach_undo_impl() -> R<TeachState> {
    let mut g = SESSION.lock().unwrap();
    if let Some(s) = g.as_mut() {
        s.rec.undo();
    }
    Ok(snapshot(&g))
}

#[tauri::command]
pub fn loop_teach_state() -> R<TeachState> {
    teach_state_impl()
}

/// `loop_teach_state` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn teach_state_impl() -> R<TeachState> {
    Ok(snapshot(&SESSION.lock().unwrap()))
}

/// The skill YAML for what was recorded so far, to review (recording goes on until saved).
#[tauri::command]
pub fn loop_teach_finish(title: String) -> R<String> {
    teach_finish_impl(title)
}

/// `loop_teach_finish` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn teach_finish_impl(title: String) -> R<String> {
    let mut g = SESSION.lock().unwrap();
    let Some(s) = g.as_mut() else {
        return Err("没有在示范".into());
    };
    if s.rec.steps.is_empty() {
        return Err("还没有记下任何一步".into());
    }
    let title = if title.trim().is_empty() {
        "我示范的流程".to_string()
    } else {
        title
    };
    Ok(s.rec.compile(&loop_core::teach::new_name(), &title))
}

/// Save the (possibly edited) YAML as the user's skill; ends the recording.
#[tauri::command]
pub fn loop_teach_save(state: State<'_, AppState>, yaml: String) -> R<String> {
    teach_save_impl(&state, yaml)
}

/// `loop_teach_save` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn teach_save_impl(state: &AppState, yaml: String) -> R<String> {
    let skill = loop_core::teach::save(&yaml).map_err(|e| format!("{e:#}"))?;
    state.engine.orch.forget_skill(&skill.id);
    if let Some(s) = SESSION.lock().unwrap().take() {
        s.stop.store(true, Ordering::Relaxed);
    }
    Ok(skill.id)
}

/// Throw the recording away (the phone stays taken over until the user hands it back).
#[tauri::command]
pub fn loop_teach_cancel() -> R<()> {
    teach_cancel_impl()
}

/// `loop_teach_cancel` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn teach_cancel_impl() -> R<()> {
    if let Some(s) = SESSION.lock().unwrap().take() {
        s.stop.store(true, Ordering::Relaxed);
    }
    Ok(())
}
