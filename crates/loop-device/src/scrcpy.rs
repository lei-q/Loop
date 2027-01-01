//! scrcpy-server session management (protocol of scrcpy v3.3.1).
//!
//! One `Session` per device: pushes the server jar, starts it through `adb shell`,
//! connects the video + control sockets over an `adb forward` tunnel, and fans the
//! H.264 packet stream out to any number of viewers. The packets since the latest
//! keyframe are cached so a newly attached viewer can start decoding immediately.

use crate::adb;
use crate::control;
use anyhow::{Context, Result, anyhow, bail};
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio_util::sync::CancellationToken;

pub const SERVER_VERSION: &str = "3.3.1";
pub const DEVICE_SERVER_PATH: &str = "/data/local/tmp/echo-hand-scrcpy-server.jar";

/// Header flags of the packet frames we forward to viewers: `[flags u8][pts u64 BE][data]`.
pub const FLAG_CONFIG: u8 = 1;
pub const FLAG_KEY: u8 = 2;

#[derive(Debug, Clone, Copy)]
pub struct MirrorOptions {
    pub max_size: u32,
    pub bit_rate: u32,
    pub max_fps: u32,
}

impl MirrorOptions {
    /// 投屏清晰度: hd (default) / sd / smooth.
    pub fn quality(q: &str) -> MirrorOptions {
        match q {
            "smooth" => MirrorOptions {
                max_size: 720,
                bit_rate: 1_500_000,
                max_fps: 15,
            },
            "sd" => MirrorOptions {
                max_size: 1024,
                bit_rate: 3_000_000,
                max_fps: 24,
            },
            _ => MirrorOptions {
                max_size: 1280,
                bit_rate: 6_000_000,
                max_fps: 30,
            },
        }
    }
}

impl Default for MirrorOptions {
    fn default() -> Self {
        Self {
            max_size: 1024,
            bit_rate: 3_000_000,
            max_fps: 30,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub serial: String,
    pub device_name: String,
    pub width: u32,
    pub height: u32,
}

pub type Packet = tokio_tungstenite::tungstenite::Bytes;

/// Host-side times. A completed socket write is not a device acknowledgement.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlTiming {
    pub queue_ms: u64,
    pub write_ms: u64,
}

enum ControlWrite {
    Packet(Vec<u8>),
    Gesture {
        points: Vec<Vec<u8>>,
        duration: Duration,
        queued: tokio::time::Instant,
        done: oneshot::Sender<ControlTiming>,
    },
}

#[derive(Default)]
struct Gop {
    config: Option<Packet>,
    since_key: Vec<Packet>,
}

pub struct Session {
    pub info: SessionInfo,
    video_tx: broadcast::Sender<Packet>,
    gop: Mutex<Gop>,
    control_tx: mpsc::Sender<ControlWrite>,
    /// Current video frame size as reported by a viewer (changes on rotation).
    size: Mutex<(u16, u16)>,
    clipboard_seq: Mutex<u64>,
    cancel: CancellationToken,
    /// When the last video packet arrived (ms since UNIX epoch), for the stall watchdog.
    last_packet: std::sync::atomic::AtomicI64,
    /// Phone clipboard changes (text), for phone → computer copy.
    clipboard_tx: broadcast::Sender<String>,
    /// scrcpy acknowledges clipboard and clipboard-paste control messages.
    clipboard_ack: broadcast::Sender<u64>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl Session {
    /// Ask the encoder for a fresh config + keyframe (a viewer that joined late, or a decoder
    /// that broke, can repaint without waiting for the screen to change).
    pub async fn request_keyframe(&self) -> Result<()> {
        self.send(control::reset_video()).await
    }

    /// Text the phone copies from now on (the phone announces each clipboard change).
    pub fn clipboard_changes(&self) -> broadcast::Receiver<String> {
        self.clipboard_tx.subscribe()
    }

    /// Put text on the phone's clipboard without pasting (computer → phone copy).
    pub async fn set_clipboard(&self, s: &str) -> Result<()> {
        let seq = {
            let mut g = self.clipboard_seq.lock().unwrap();
            *g += 1;
            *g
        };
        self.send(control::set_clipboard(seq, s)).await
    }

    /// Ask for the phone's clipboard text; it arrives on `clipboard_changes`. `press_copy`
    /// first presses COPY on the phone (copies the current selection).
    pub async fn request_clipboard(&self, press_copy: bool) -> Result<()> {
        self.send(control::get_clipboard(press_copy)).await
    }

    /// Milliseconds since the last video packet.
    pub fn idle_ms(&self) -> i64 {
        now_ms() - self.last_packet.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Subscribe and get the cached packets needed to start decoding.
    pub fn subscribe(&self) -> (Vec<Packet>, broadcast::Receiver<Packet>) {
        // Hold the gop lock so no packet is both in the snapshot and in the receiver.
        let gop = self.gop.lock().unwrap();
        let rx = self.video_tx.subscribe();
        let mut snap = Vec::with_capacity(gop.since_key.len() + 1);
        if let Some(c) = &gop.config {
            snap.push(c.clone());
        }
        snap.extend(gop.since_key.iter().cloned());
        (snap, rx)
    }

    pub fn set_size(&self, w: u16, h: u16) {
        *self.size.lock().unwrap() = (w, h);
    }

    pub fn is_alive(&self) -> bool {
        !self.cancel.is_cancelled()
    }

    pub fn stop(&self) {
        self.cancel.cancel();
    }

    /// Resolves when the session has ended (scrcpy-server exited, stream broke, or stopped).
    pub async fn ended(&self) {
        self.cancel.cancelled().await
    }

    async fn send(&self, msg: Vec<u8>) -> Result<()> {
        self.control_tx
            .send(ControlWrite::Packet(msg))
            .await
            .map_err(|_| anyhow!("control channel closed"))
    }

    pub fn video_size(&self) -> (u16, u16) {
        *self.size.lock().unwrap()
    }

    /// One queue item for the whole gesture. A closed acknowledgement never
    /// authorizes sending the same action a second time through adb.
    pub async fn gesture(
        &self,
        action: &crate::device::Action,
        display: (u32, u32),
    ) -> Result<Option<ControlTiming>> {
        let Some((points, duration)) = gesture_packets(action, display, self.video_size()) else {
            return Ok(None);
        };
        let (done, receipt) = oneshot::channel();
        let write = ControlWrite::Gesture {
            points,
            duration,
            queued: tokio::time::Instant::now(),
            done,
        };
        self.control_tx
            .try_send(write)
            .map_err(|_| anyhow!("投屏控制队列已满或断开，请核对手机"))?;
        let timing = tokio::time::timeout(duration + Duration::from_secs(2), receipt)
            .await
            .context("触控写入超时，请核对手机")?
            .context("投屏连接中断，请核对手机")?;
        Ok(Some(timing))
    }

    fn to_px(&self, nx: f32, ny: f32) -> (i32, i32, u16, u16) {
        let (w, h) = *self.size.lock().unwrap();
        let x = (nx.clamp(0.0, 1.0) * w as f32).round() as i32;
        let y = (ny.clamp(0.0, 1.0) * h as f32).round() as i32;
        (x.min(w as i32 - 1).max(0), y.min(h as i32 - 1).max(0), w, h)
    }

    /// Touch with normalised coordinates (0..1), so one gesture can drive devices of any resolution.
    pub async fn touch(&self, action: u8, nx: f32, ny: f32) -> Result<()> {
        let (x, y, w, h) = self.to_px(nx, ny);
        self.send(control::touch(action, x, y, w, h)).await
    }

    pub async fn scroll(&self, nx: f32, ny: f32, dx: f32, dy: f32) -> Result<()> {
        let (x, y, w, h) = self.to_px(nx, ny);
        self.send(control::scroll(x, y, w, h, dx, dy)).await
    }

    pub async fn key(&self, action: Option<u8>, code: i32) -> Result<()> {
        match action {
            Some(a) => self.send(control::keycode(a, code)).await,
            None => {
                self.send(control::keycode(control::ACTION_DOWN, code))
                    .await?;
                self.send(control::keycode(control::ACTION_UP, code)).await
            }
        }
    }

    /// Send Ctrl+A as a single modified key. The caller must confirm the
    /// actual selection before replacing any text.
    pub async fn select_all(&self) -> Result<()> {
        const CTRL_LEFT: i32 = 0x1000 | 0x2000;
        for action in [control::ACTION_DOWN, control::ACTION_UP] {
            self.send(control::keycode_with_meta(action, 29, CTRL_LEFT))
                .await?;
        }
        Ok(())
    }

    pub async fn back(&self) -> Result<()> {
        self.send(control::back_or_screen_on(control::ACTION_DOWN))
            .await?;
        self.send(control::back_or_screen_on(control::ACTION_UP))
            .await
    }

    /// Type arbitrary Unicode text into the focused field via clipboard paste.
    pub async fn paste_text(&self, s: &str) -> Result<()> {
        let seq = {
            let mut g = self.clipboard_seq.lock().unwrap();
            *g += 1;
            *g
        };
        let mut acks = self.clipboard_ack.subscribe();
        self.send(control::set_clipboard_paste(seq, s)).await?;
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                match acks.recv().await {
                    Ok(n) if n == seq => return Ok(()),
                    Ok(_) => continue,
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => {
                        return Err(anyhow!("手机投屏控制已断开"));
                    }
                }
            }
        })
        .await
        .map_err(|_| anyhow!("手机没有确认收到输入，请重新点一下输入框后再试"))?
    }

    /// Inject text through scrcpy's InputConnection path. This is useful for
    /// apps whose search field ignores clipboard paste while still accepting
    /// normal text injection.
    pub async fn inject_text(&self, s: &str) -> Result<()> {
        self.send(control::text(s)).await
    }
}

pub struct SessionManager {
    pub(crate) server_jar: PathBuf,
    pub options: Mutex<MirrorOptions>,
    /// Per-phone overrides of `options` (投屏清晰度).
    per_device: Mutex<HashMap<String, MirrorOptions>>,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    start_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl SessionManager {
    pub fn new(server_jar: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            server_jar,
            options: Mutex::new(MirrorOptions::default()),
            per_device: Mutex::new(HashMap::new()),
            sessions: Mutex::new(HashMap::new()),
            start_locks: Mutex::new(HashMap::new()),
        })
    }

    pub fn get(&self, serial: &str) -> Option<Arc<Session>> {
        self.sessions
            .lock()
            .unwrap()
            .get(serial)
            .filter(|s| s.is_alive())
            .cloned()
    }

    pub fn active_serials(&self) -> Vec<String> {
        self.sessions
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, s)| s.is_alive())
            .map(|(k, _)| k.clone())
            .collect()
    }

    pub fn stop(&self, serial: &str) {
        if let Some(s) = self.sessions.lock().unwrap().remove(serial) {
            s.stop();
        }
    }

    /// Set a phone's mirror quality; a running session restarts with it (viewers reconnect).
    pub fn set_device_options(&self, serial: &str, opts: MirrorOptions) {
        let changed = self
            .per_device
            .lock()
            .unwrap()
            .insert(serial.to_string(), opts)
            .map(|o| {
                o.max_size != opts.max_size
                    || o.bit_rate != opts.bit_rate
                    || o.max_fps != opts.max_fps
            })
            .unwrap_or(true);
        if changed {
            self.stop(serial);
        }
    }

    pub fn stop_all(&self) {
        for (_, s) in self.sessions.lock().unwrap().drain() {
            s.stop();
        }
    }

    /// Return the running session for `serial`, starting one if needed.
    pub async fn ensure(self: &Arc<Self>, serial: &str) -> Result<Arc<Session>> {
        if let Some(s) = self.get(serial) {
            return Ok(s);
        }
        let lock = self
            .start_locks
            .lock()
            .unwrap()
            .entry(serial.to_string())
            .or_default()
            .clone();
        let _guard = lock.lock().await;
        if let Some(s) = self.get(serial) {
            return Ok(s);
        }
        let opts = self
            .per_device
            .lock()
            .unwrap()
            .get(serial)
            .copied()
            .unwrap_or(*self.options.lock().unwrap());
        let session = self.start(serial, opts).await?;
        self.sessions
            .lock()
            .unwrap()
            .insert(serial.to_string(), session.clone());
        Ok(session)
    }

    async fn start(self: &Arc<Self>, serial: &str, opts: MirrorOptions) -> Result<Arc<Session>> {
        let jar = self.server_jar.to_string_lossy().to_string();
        adb::run_serial(serial, &["push", &jar, DEVICE_SERVER_PATH])
            .await
            .context("push scrcpy-server")?;

        let scid: u32 = rand::random::<u32>() & 0x7fff_ffff;
        let socket = format!("localabstract:scrcpy_{scid:08x}");
        let port_out = adb::run_serial(serial, &["forward", "tcp:0", &socket]).await?;
        let port: u16 = port_out.trim().parse().context("parse forwarded port")?;
        let local_spec = format!("tcp:{port}");

        let result = self.start_inner(serial, opts, scid, port).await;
        // The tunnel is only needed while connecting.
        let _ = adb::run_serial(serial, &["forward", "--remove", &local_spec]).await;
        result
    }

    async fn start_inner(
        self: &Arc<Self>,
        serial: &str,
        opts: MirrorOptions,
        scid: u32,
        port: u16,
    ) -> Result<Arc<Session>> {
        let server: Vec<String> = vec![
            format!("CLASSPATH={DEVICE_SERVER_PATH}"),
            "app_process".into(),
            "/".into(),
            "com.genymobile.scrcpy.Server".into(),
            SERVER_VERSION.into(),
            format!("scid={scid:08x}"),
            "log_level=info".into(),
            "tunnel_forward=true".into(),
            "audio=false".into(),
            "video_codec=h264".into(),
            format!("max_size={}", opts.max_size),
            format!("video_bit_rate={}", opts.bit_rate),
            format!("max_fps={}", opts.max_fps),
            // Short GOP so new viewers attach fast and the keyframe cache stays small.
            "video_codec_options=i-frame-interval:int=2".into(),
            // Phone → computer copy reads the clipboard on request (GET_CLIPBOARD). Autosync
            // (the phone pushing every change) is off: on Android 15 the change listener fires
            // for the app's own copies and often reads nothing.
            "clipboard_autosync=false".into(),
            "power_off_on_close=false".into(),
        ];
        // On phones whose adb runs as root (many cloud / dev ROMs), Android 15 refuses
        // clipboard reads from root claiming to be com.android.shell. Run the server as the
        // shell user there, so phone → computer copy works; elsewhere run it as usual.
        let as_shell = adbd_is_root(serial).await;
        let mut args: Vec<String> = vec!["-s".into(), serial.into(), "shell".into()];
        if as_shell {
            args.extend([
                "su".into(),
                "shell".into(),
                "sh".into(),
                "-c".into(),
                format!("'{}'", server.join(" ")),
            ]);
        } else {
            args.extend(server);
        }
        let mut child = adb::adb_cmd()
            .args(&args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .context("spawn scrcpy-server")?;

        let tag = serial.to_string();
        if let Some(out) = child.stdout.take() {
            let tag = tag.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(out).lines();
                while let Ok(Some(l)) = lines.next_line().await {
                    log::info!("[scrcpy {tag}] {l}");
                }
            });
        }
        if let Some(err) = child.stderr.take() {
            tokio::spawn(async move {
                let mut lines = BufReader::new(err).lines();
                while let Ok(Some(l)) = lines.next_line().await {
                    log::warn!("[scrcpy {tag}] {l}");
                }
            });
        }

        // With tunnel_forward the server listens on the device; connecting to the forwarded
        // port succeeds even before it's up, so only a received dummy byte proves readiness.
        let mut video = None;
        for _ in 0..100 {
            if let Ok(Some(_)) = child.try_wait() {
                bail!("scrcpy-server exited during startup (see logs)");
            }
            if let Ok(mut s) = TcpStream::connect(("127.0.0.1", port)).await {
                let mut b = [0u8; 1];
                if let Ok(Ok(1)) =
                    tokio::time::timeout(Duration::from_millis(500), s.read(&mut b)).await
                {
                    video = Some(s);
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let mut video = video.ok_or_else(|| anyhow!("timed out connecting to scrcpy-server"))?;
        let control = TcpStream::connect(("127.0.0.1", port))
            .await
            .context("connect control socket")?;
        video.set_nodelay(true).ok();
        control.set_nodelay(true).ok();

        let mut name = [0u8; 64];
        video
            .read_exact(&mut name)
            .await
            .context("read device meta")?;
        let device_name = String::from_utf8_lossy(&name)
            .trim_end_matches('\0')
            .to_string();
        let mut codec = [0u8; 12];
        video
            .read_exact(&mut codec)
            .await
            .context("read codec meta")?;
        let width = u32::from_be_bytes(codec[4..8].try_into().unwrap());
        let height = u32::from_be_bytes(codec[8..12].try_into().unwrap());

        let (video_tx, _) = broadcast::channel(512);
        let (control_tx, control_rx) = mpsc::channel(256);
        let cancel = CancellationToken::new();
        let session = Arc::new(Session {
            info: SessionInfo {
                serial: serial.to_string(),
                device_name,
                width,
                height,
            },
            video_tx,
            gop: Mutex::new(Gop::default()),
            control_tx,
            size: Mutex::new((width as u16, height as u16)),
            clipboard_seq: Mutex::new(0),
            cancel: cancel.clone(),
            last_packet: std::sync::atomic::AtomicI64::new(now_ms()),
            clipboard_tx: broadcast::channel(16).0,
            clipboard_ack: broadcast::channel(16).0,
        });

        let (control_read, control_write) = control.into_split();
        tokio::spawn(control_writer(control_write, control_rx, cancel.clone()));
        tokio::spawn(device_messages(control_read, session.clone()));
        tokio::spawn(video_reader(video, session.clone()));

        // Stall watchdog. A still screen sends no packets, which is normal; but when the WiFi
        // link drops, the tunnel can hang without an error and the viewer stays black forever.
        // After 20 s of silence, ask for a keyframe; if none arrives within 5 s, the stream is
        // dead: end the session so viewers reconnect (which starts a fresh one).
        {
            let sess = session.clone();
            let cancel = cancel.clone();
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = cancel.cancelled() => return,
                        _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                    }
                    if sess.idle_ms() < 20_000 {
                        continue;
                    }
                    let asked = now_ms();
                    if sess.request_keyframe().await.is_err() {
                        log::warn!(
                            "mirror {}: control channel gone, restarting",
                            sess.info.serial
                        );
                        cancel.cancel();
                        return;
                    }
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    if sess.last_packet.load(std::sync::atomic::Ordering::Relaxed) < asked {
                        log::warn!(
                            "mirror {}: no video after a keyframe request, restarting",
                            sess.info.serial
                        );
                        cancel.cancel();
                        return;
                    }
                }
            });
        }

        // Supervisor: tear down the session when anything ends.
        let mgr = Arc::downgrade(self);
        let sess = session.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = child.wait() => {},
                _ = cancel.cancelled() => {},
            }
            cancel.cancel();
            let _ = child.kill().await;
            if let Some(mgr) = mgr.upgrade() {
                let mut map = mgr.sessions.lock().unwrap();
                if map
                    .get(&sess.info.serial)
                    .is_some_and(|s| Arc::ptr_eq(s, &sess))
                {
                    map.remove(&sess.info.serial);
                }
            }
            log::info!("mirror session ended: {}", sess.info.serial);
        });

        Ok(session)
    }
}

/// Whether `adb shell` runs as root on this phone (and `su shell` is available to drop it).
pub(crate) async fn adbd_is_root(serial: &str) -> bool {
    match adb::run_serial(serial, &["shell", "id -u; su shell id -u 2>/dev/null"]).await {
        Ok(out) => {
            let mut l = out.lines().map(str::trim);
            l.next() == Some("0") && l.next() == Some("2000")
        }
        Err(_) => false,
    }
}

async fn video_reader(mut sock: TcpStream, session: Arc<Session>) {
    let res: Result<()> = async {
        let mut header = [0u8; 12];
        loop {
            tokio::select! {
                r = sock.read_exact(&mut header) => { r?; }
                _ = session.cancel.cancelled() => return Ok(()),
            }
            let pts_flags = u64::from_be_bytes(header[0..8].try_into().unwrap());
            let len = u32::from_be_bytes(header[8..12].try_into().unwrap()) as usize;
            let is_config = pts_flags & (1 << 63) != 0;
            let is_key = pts_flags & (1 << 62) != 0;
            let pts = pts_flags & ((1 << 62) - 1);

            let mut buf = vec![0u8; 9 + len];
            buf[0] = if is_config {
                FLAG_CONFIG
            } else if is_key {
                FLAG_KEY
            } else {
                0
            };
            buf[1..9].copy_from_slice(&pts.to_be_bytes());
            sock.read_exact(&mut buf[9..]).await?;
            if is_config {
                // A new config is sent on rotation; track the frame size for touch mapping.
                if let Some((w, h)) = crate::h264::sps_size(&buf[9..]) {
                    session.set_size(w as u16, h as u16);
                }
            }
            let pkt = Packet::from(buf);

            let mut gop = session.gop.lock().unwrap();
            if is_config {
                gop.config = Some(pkt.clone());
                gop.since_key.clear();
            } else if is_key {
                gop.since_key.clear();
                gop.since_key.push(pkt.clone());
            } else if !gop.since_key.is_empty() {
                gop.since_key.push(pkt.clone());
            }
            session
                .last_packet
                .store(now_ms(), std::sync::atomic::Ordering::Relaxed);
            let _ = session.video_tx.send(pkt);
        }
    }
    .await;
    if let Err(e) = res {
        log::warn!("video stream of {} ended: {e}", session.info.serial);
    }
    session.cancel.cancel();
}

fn gesture_packets(
    action: &crate::device::Action,
    display: (u32, u32),
    video: (u16, u16),
) -> Option<(Vec<Vec<u8>>, Duration)> {
    use crate::device::Action;
    let (width, height) = display;
    let (w, h) = video;
    if width == 0 || height == 0 || w == 0 || h == 0 {
        return None;
    }
    // scrcpy encoders round to block boundaries. Never use a rotated or cropped stream.
    if (f64::from(w) * f64::from(height) / (f64::from(h) * f64::from(width)) - 1.).abs() > 0.015 {
        return None;
    }
    let (from, to, ms) = match *action {
        Action::Tap { x, y } => ((x, y), (x, y), 0),
        Action::Swipe { x1, y1, x2, y2, ms } => ((x1, y1), (x2, y2), ms.unwrap_or(300)),
        Action::Home | Action::Back => {
            let code = if matches!(action, Action::Home) {
                control::keycode::HOME
            } else {
                control::keycode::BACK
            };
            return Some((
                vec![
                    control::keycode(control::ACTION_DOWN, code),
                    control::keycode(control::ACTION_UP, code),
                ],
                Duration::ZERO,
            ));
        }
        _ => return None,
    };
    if ms > 1000
        || [from, to]
            .iter()
            .any(|&(x, y)| x < 0 || y < 0 || x as u32 >= width || y as u32 >= height)
    {
        return None;
    }
    let count = ms.div_ceil(16).max(1);
    let mut points = Vec::with_capacity(count as usize + 1);
    for step in 0..=count {
        let map = |a: i32, b: i32, source: u32, target: u16| {
            let value = f64::from(a) + f64::from(b - a) * f64::from(step) / f64::from(count);
            ((value * f64::from(target) / f64::from(source)).round() as i32)
                .min(i32::from(target) - 1)
        };
        let kind = if step == 0 {
            control::ACTION_DOWN
        } else if step == count {
            control::ACTION_UP
        } else {
            control::ACTION_MOVE
        };
        points.push(control::touch(
            kind,
            map(from.0, to.0, width, w),
            map(from.1, to.1, height, h),
            w,
            h,
        ));
    }
    Some((points, Duration::from_millis(u64::from(ms))))
}

async fn write_control(
    w: &mut (impl AsyncWriteExt + Unpin),
    message: ControlWrite,
) -> std::io::Result<()> {
    match message {
        ControlWrite::Packet(bytes) => w.write_all(&bytes).await,
        ControlWrite::Gesture {
            points,
            duration,
            queued,
            mut done,
        } => {
            if done.is_closed() {
                return Ok(());
            }
            let start = tokio::time::Instant::now();
            let last = points.len() - 1;
            for (i, packet) in points.iter().enumerate() {
                if i > 0 && !duration.is_zero() {
                    tokio::select! {
                        _ = done.closed() => {
                            // Release the finger at the last written position on takeover.
                            let mut up = points[i-1].clone();
                            up[1] = control::ACTION_UP;
                            up[22..24].fill(0);
                            return w.write_all(&up).await;
                        }
                        _ = tokio::time::sleep_until(start + duration * i as u32 / last as u32) => {}
                    }
                }
                w.write_all(packet).await?;
            }
            w.flush().await?;
            let _ = done.send(ControlTiming {
                queue_ms: start.duration_since(queued).as_millis() as u64,
                write_ms: start.elapsed().as_millis() as u64,
            });
            Ok(())
        }
    }
}

#[cfg(test)]
mod gesture_tests {
    use super::*;
    use crate::device::Action;

    #[test]
    fn maps_coordinates_and_refuses_a_rotated_mirror() {
        let tap = Action::Tap { x: 720, y: 1280 };
        let (packets, duration) = gesture_packets(&tap, (1440, 2560), (576, 1024)).unwrap();
        assert!(duration.is_zero());
        assert_eq!(
            packets,
            [
                control::touch(control::ACTION_DOWN, 288, 512, 576, 1024),
                control::touch(control::ACTION_UP, 288, 512, 576, 1024)
            ]
        );
        assert!(gesture_packets(&tap, (1440, 2560), (1024, 576)).is_none());
        assert!(gesture_packets(&tap, (720, 1280), (576, 1024)).is_none());
    }

    #[tokio::test]
    async fn control_receipt_separates_queue_from_socket_write() {
        let (points, duration) =
            gesture_packets(&Action::Tap { x: 40, y: 40 }, (720, 1280), (720, 1280)).unwrap();
        let (mut writer, mut reader) = tokio::io::duplex(128);
        let (done, receipt) = oneshot::channel();
        let queued = tokio::time::Instant::now() - Duration::from_millis(30);
        write_control(
            &mut writer,
            ControlWrite::Gesture {
                points,
                duration,
                queued,
                done,
            },
        )
        .await
        .unwrap();
        assert!(receipt.await.unwrap().queue_ms >= 30);
        let mut packets = [0; 64];
        reader.read_exact(&mut packets).await.unwrap();
        assert_eq!(packets[1], control::ACTION_DOWN);
        assert_eq!(packets[33], control::ACTION_UP);
    }

    #[tokio::test]
    async fn cancelled_swipe_releases_finger_and_drops_queued_gestures() {
        let swipe = Action::Swipe {
            x1: 400,
            y1: 900,
            x2: 400,
            y2: 200,
            ms: Some(350),
        };
        let (points, duration) = gesture_packets(&swipe, (720, 1280), (720, 1280)).unwrap();
        let (mut writer, mut reader) = tokio::io::duplex(1024);
        let (done, receipt) = oneshot::channel();
        drop(receipt);
        write_control(
            &mut writer,
            ControlWrite::Gesture {
                points: points.clone(),
                duration,
                queued: tokio::time::Instant::now(),
                done,
            },
        )
        .await
        .unwrap();
        let (done, receipt) = oneshot::channel();
        let send = tokio::spawn(async move {
            write_control(
                &mut writer,
                ControlWrite::Gesture {
                    points,
                    duration,
                    queued: tokio::time::Instant::now(),
                    done,
                },
            )
            .await
        });
        let mut first = [0; 32];
        reader.read_exact(&mut first).await.unwrap();
        assert_eq!(first[1], control::ACTION_DOWN);
        drop(receipt);
        send.await.unwrap().unwrap();
        let mut rest = Vec::new();
        reader.read_to_end(&mut rest).await.unwrap();
        assert_eq!(
            rest,
            control::touch(control::ACTION_UP, 400, 900, 720, 1280)
        );
    }
}

async fn control_writer(
    mut w: tokio::net::tcp::OwnedWriteHalf,
    mut rx: mpsc::Receiver<ControlWrite>,
    cancel: CancellationToken,
) {
    loop {
        tokio::select! {
            m = rx.recv() => match m {
                Some(m) => if write_control(&mut w, m).await.is_err() { break },
                None => break,
            },
            _ = cancel.cancelled() => break,
        }
    }
    cancel.cancel();
}

/// Device -> client messages: the phone's clipboard (sent whenever it changes, since
/// clipboard_autosync is on) and paste acks.
async fn device_messages(mut r: tokio::net::tcp::OwnedReadHalf, session: Arc<Session>) {
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        tokio::select! {
            n = r.read(&mut chunk) => match n {
                Ok(0) | Err(_) => break,
                        Ok(n) => { if std::env::var_os("LOOP_CLIP_DEBUG").is_some() { eprintln!("device msg bytes {n}: {:02x?}", &chunk[..n.min(16)]); } buf.extend_from_slice(&chunk[..n]) },
            },
            _ = session.cancel.cancelled() => break,
        }
        while let Some((msg, used)) = control::parse_device_msg(&buf) {
            buf.drain(..used);
            match msg {
                control::DeviceMsg::Clipboard(text) => {
                    let _ = session.clipboard_tx.send(text);
                }
                control::DeviceMsg::AckClipboard(seq) => {
                    let _ = session.clipboard_ack.send(seq);
                }
                control::DeviceMsg::Other => {}
            }
        }
        if buf.len() > 1 << 20 {
            buf.clear(); // garbage; resync on the next message
        }
    }
}
