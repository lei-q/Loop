//! Each native surface owns one ordered scrcpy subscription. The private opaque
//! handle is retained by ARC until the subscription and layout updates finish.
use crate::commands::AppState;
use loop_device::{
    h264,
    scrcpy::{FLAG_CONFIG, FLAG_KEY, Packet, Session},
};
use std::{
    collections::HashMap,
    ffi::c_void,
    sync::{Arc, Mutex},
};
use tauri::{State, WebviewWindow, ipc::Channel};
use tokio_util::sync::CancellationToken;

unsafe extern "C" {
    fn loop_surface_new(view: *mut c_void) -> *mut c_void;
    fn loop_surface_frame(surface: *mut c_void, x: f64, y: f64, w: f64, h: f64, vw: f64, vh: f64);
    fn loop_surface_drop(surface: *mut c_void);
    fn loop_surface_config(
        surface: *mut c_void,
        sps: *const u8,
        sps_len: usize,
        pps: *const u8,
        pps_len: usize,
    ) -> bool;
    fn loop_surface_push(surface: *mut c_void, bytes: *const u8, size: usize, pts: i64) -> bool;
}

struct Surface(*mut c_void);
// ARC retains the view across threads. Layout and removal are marshalled to the
// main queue in mirror.mm, and only one task writes the sample buffer stream.
unsafe impl Send for Surface {}
unsafe impl Sync for Surface {}
impl Drop for Surface {
    fn drop(&mut self) {
        unsafe { loop_surface_drop(self.0) }
    }
}

#[derive(Default)]
pub struct Wall(Mutex<HashMap<String, (Arc<Surface>, CancellationToken)>>);

#[tauri::command]
pub async fn native_mirror_start(
    window: WebviewWindow,
    state: State<'_, AppState>,
    wall: State<'_, Wall>,
    serial: String,
    events: Channel<serde_json::Value>,
) -> Result<String, String> {
    let session = state.mgr.ensure(&serial).await.map_err(|e| e.to_string())?;
    let (send, receive) = tokio::sync::oneshot::channel();
    window
        .with_webview(move |web| {
            // Tauri owns the WKWebView on the main thread throughout this callback.
            let raw = unsafe { loop_surface_new(web.inner()) };
            let _ = send.send((!raw.is_null()).then(|| Arc::new(Surface(raw))));
        })
        .map_err(|e| e.to_string())?;
    let surface = receive.await.ok().flatten().ok_or("原生投屏不可用")?;
    let token = CancellationToken::new();
    let id = loop_core::runlog::new_id("surface");
    wall.0
        .lock()
        .unwrap()
        .insert(id.clone(), (surface.clone(), token.clone()));
    let key = id.clone();
    tauri::async_runtime::spawn(async move {
        use tauri::Manager;
        let result = tokio::select! {
            _=token.cancelled()=>return,
            result=render(&surface,&session,&events)=>result,
        };
        window.state::<Wall>().0.lock().unwrap().remove(&key);
        if result.is_err() {
            let _ = events.send(serde_json::json!({"fallback":true}));
        }
    });
    Ok(id)
}

#[tauri::command]
pub fn native_mirror_layout(wall: State<'_, Wall>, id: String, rect: [f64; 6]) {
    let [x, y, w, h, vw, vh] = rect;
    if !rect.iter().all(|n| n.is_finite()) || w < 0. || h < 0. || vw <= 0. || vh <= 0. {
        return;
    }
    if let Some((surface, _)) = wall.0.lock().unwrap().get(&id) {
        unsafe { loop_surface_frame(surface.0, x, y, w, h, vw, vh) };
    }
}

#[tauri::command]
pub fn native_mirror_stop(wall: State<'_, Wall>, id: String) {
    if let Some((_, token)) = wall.0.lock().unwrap().remove(&id) {
        token.cancel();
    }
}

impl Wall {
    pub fn clear(&self) {
        for (_, (_, token)) in self.0.lock().unwrap().drain() {
            token.cancel();
        }
    }
}

async fn render(
    surface: &Surface,
    session: &Session,
    events: &Channel<serde_json::Value>,
) -> anyhow::Result<()> {
    let (snapshot, mut packets) = session.subscribe();
    // Subscribe first so the requested keyframe cannot be lost. Skip stale
    // frames from the cached GOP to avoid overflowing the hardware renderer.
    let mut initial = snapshot
        .into_iter()
        .filter(|packet| packet[0] & FLAG_CONFIG != 0);
    let mut waiting = true;
    let mut configured = false;
    let mut dimensions = None;
    let mut avcc = Vec::new();
    session.request_keyframe().await?;
    loop {
        let packet: Packet = match initial.next() {
            Some(packet) => packet,
            None => tokio::select! {
                _=session.ended()=>anyhow::bail!("投屏已断开"),
                next=packets.recv()=>next?,
            },
        };
        let data = &packet[9..];
        let units = h264::nals(data);
        if packet[0] & FLAG_CONFIG != 0 {
            let find = |kind| {
                units
                    .iter()
                    .copied()
                    .find(|n| n.first().is_some_and(|b| b & 31 == kind))
            };
            let (Some(sps), Some(pps)) = (find(7), find(8)) else {
                anyhow::bail!("缺少视频参数")
            };
            configured = unsafe {
                loop_surface_config(surface.0, sps.as_ptr(), sps.len(), pps.as_ptr(), pps.len())
            };
            anyhow::ensure!(configured, "视频参数不受支持");
            dimensions = h264::sps_size(data);
            waiting = true;
            continue;
        }
        if !configured || (waiting && packet[0] & FLAG_KEY == 0) {
            continue;
        }
        avcc.clear();
        for unit in units
            .into_iter()
            .filter(|n| !n.is_empty() && !matches!(n[0] & 31, 7 | 8))
        {
            avcc.extend_from_slice(&(unit.len() as u32).to_be_bytes());
            avcc.extend_from_slice(unit);
        }
        if avcc.is_empty() {
            continue;
        }
        let pts = i64::from_be_bytes(packet[1..9].try_into()?);
        anyhow::ensure!(
            unsafe { loop_surface_push(surface.0, avcc.as_ptr(), avcc.len(), pts) },
            "视频层不可用"
        );
        if waiting {
            let (width, height) = dimensions.unwrap_or((session.info.width, session.info.height));
            events.send(serde_json::json!({"width":width,"height":height}))?;
            waiting = false;
        }
    }
}
