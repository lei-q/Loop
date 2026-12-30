//! Private camera / microphone sources for the desktop recorder. Each socket owns
//! its own scrcpy process. No device control or audio playback, no shared GOP cache.
use crate::{
    adb,
    scrcpy::{self, FLAG_CONFIG, FLAG_KEY, SessionManager},
};
use anyhow::{Context, Result, bail, ensure};
use futures_util::{SinkExt, StreamExt};
use std::{process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, BufReader},
    net::TcpStream,
    process::Child,
    time::{sleep, timeout},
};
use tokio_tungstenite::{WebSocketStream, tungstenite::Message};

#[derive(Clone, Copy)]
pub(crate) enum Source {
    Front,
    Back,
    Mic,
}

impl Source {
    fn args(self) -> Vec<String> {
        match self {
            Self::Mic => vec![
                "video=false",
                "audio=true",
                "audio_source=mic",
                "audio_codec=raw",
            ],
            facing => vec![
                "audio=false",
                "video_source=camera",
                "video_codec=h264",
                if matches!(facing, Self::Front) {
                    "camera_facing=front"
                } else {
                    "camera_facing=back"
                },
                "camera_size=1280x720",
                "video_bit_rate=8000000",
                "video_codec_options=i-frame-interval:int=1",
            ],
        }
        .into_iter()
        .map(String::from)
        .collect()
    }
}

struct Input {
    _process: Child,
    socket: TcpStream,
    mic: bool,
}

async fn connect(serial: &str, source: Source, scid: u32, port: u16) -> Result<Input> {
    let mut server = vec![
        format!("CLASSPATH={}", scrcpy::DEVICE_SERVER_PATH),
        "app_process".into(),
        "/".into(),
        "com.genymobile.scrcpy.Server".into(),
        scrcpy::SERVER_VERSION.into(),
        format!("scid={scid:08x}"),
        "tunnel_forward=true".into(),
        "control=false".into(),
        "cleanup=false".into(),
    ];
    server.extend(source.args());
    let mut cmd = adb::adb_cmd();
    cmd.args(["-s", serial, "shell"]);
    if scrcpy::adbd_is_root(serial).await {
        cmd.args([
            "su",
            "shell",
            "sh",
            "-c",
            &format!("'{}'", server.join(" ")),
        ]);
    } else {
        cmd.args(server);
    }
    let mut child = cmd
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut socket = loop {
        ensure!(
            child.try_wait()?.is_none(),
            "手机采集服务启动失败，请解锁手机并检查设备权限"
        );
        if let Ok(mut sock) = TcpStream::connect(("127.0.0.1", port)).await
            && let Ok(Ok(0)) = timeout(Duration::from_millis(500), sock.read_u8()).await
        {
            break sock;
        }
        sleep(Duration::from_millis(80)).await;
    };
    socket.read_exact(&mut [0; 64]).await?;
    let mic = matches!(source, Source::Mic);
    let codec = socket.read_u32().await?;
    ensure!(
        codec == if mic { 0x00726177 } else { 0x68323634 },
        "手机不支持该采集模式或设备正被占用"
    );
    if !mic {
        socket.read_exact(&mut [0; 8]).await?;
    }
    Ok(Input {
        _process: child,
        socket,
        mic,
    })
}

async fn open(mgr: &SessionManager, serial: &str, source: Source) -> Result<Input> {
    let sdk: u32 = adb::run_serial(serial, &["shell", "getprop ro.build.version.sdk"])
        .await?
        .trim()
        .parse()?;
    if sdk < 30 && matches!(source, Source::Mic) {
        bail!("手机麦克风需要 Android 11 或更高版本");
    }
    if sdk < 31 && !matches!(source, Source::Mic) {
        bail!("手机摄像头需要 Android 12 或更高版本");
    }
    adb::run_serial(
        serial,
        &[
            "push",
            &mgr.server_jar.to_string_lossy(),
            scrcpy::DEVICE_SERVER_PATH,
        ],
    )
    .await?;
    let scid = rand::random::<u32>() & 0x7fff_ffff;
    let port: u16 = adb::run_serial(
        serial,
        &[
            "forward",
            "tcp:0",
            &format!("localabstract:scrcpy_{scid:08x}"),
        ],
    )
    .await?
    .trim()
    .parse()?;
    // Cleanup must also run if the webview disconnects during startup.
    let (guard, closed) = tokio::sync::oneshot::channel::<()>();
    let target = serial.to_string();
    tokio::spawn(async move {
        let _ = closed.await;
        let _ = adb::run_serial(&target, &["forward", "--remove", &format!("tcp:{port}")]).await;
    });
    let result = timeout(Duration::from_secs(12), connect(serial, source, scid, port)).await;
    drop(guard);
    result.context("连接手机采集服务超时")?
}

impl Input {
    async fn next(&mut self) -> Result<Message> {
        loop {
            let flags = self.socket.read_u64().await?;
            let len = self.socket.read_u32().await? as usize;
            ensure!(len > 0 && len <= 16 * 1024 * 1024, "手机采集数据异常");
            let header = if self.mic { 0 } else { 9 };
            let mut data = vec![0; header + len];
            self.socket.read_exact(&mut data[header..]).await?;
            let config = flags >> 63 != 0;
            if self.mic {
                if config {
                    continue;
                }
                ensure!(len % 4 == 0, "麦克风格式异常");
            } else {
                data[0] = if config {
                    FLAG_CONFIG
                } else if flags & (1 << 62) != 0 {
                    FLAG_KEY
                } else {
                    0
                };
                data[1..9].copy_from_slice(&(flags & ((1 << 62) - 1)).to_be_bytes());
            }
            return Ok(Message::Binary(data.into()));
        }
    }
}

// A separate stdin-bound helper reads the camera mount and gravity. It never
// opens a camera. Losing it must not interrupt an ongoing H.264 read.
async fn angles(serial: &str, front: bool, sender: tokio::sync::watch::Sender<u16>) -> Result<()> {
    const JAR: &[u8] = include_bytes!("../assets/loop-angle.jar");
    let id = JAR.iter().fold(0x811c9dc5u32, |h, &b| {
        (h ^ b as u32).wrapping_mul(0x01000193)
    });
    let name = format!("loop-angle-{id:08x}.jar");
    let path = format!("/data/local/tmp/{name}");
    let local = std::env::temp_dir().join(name);
    if std::fs::read(&local).ok().as_deref() != Some(JAR) {
        std::fs::write(&local, JAR)?;
    }
    adb::run_serial(serial, &["push", &local.to_string_lossy(), &path]).await?;
    let mut child = adb::adb_cmd()
        .args([
            "-s",
            serial,
            "shell",
            &format!("CLASSPATH={path}"),
            "app_process",
            "/",
            "CameraAngle",
            if front { "front" } else { "back" },
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut lines = BufReader::new(child.stdout.take().context("angle pipe")?).lines();
    while let Some(line) = lines.next_line().await? {
        if let Some(turn @ (0 | 90 | 180 | 270)) = line
            .strip_prefix("ANGLE ")
            .and_then(|s| s.trim().parse::<u16>().ok())
        {
            sender.send_replace(turn);
        }
    }
    Ok(())
}

pub(crate) async fn serve(
    ws: WebSocketStream<TcpStream>,
    mgr: Arc<SessionManager>,
    serial: String,
    source: Source,
) -> Result<()> {
    let (mut tx, mut rx) = ws.split();
    let front = matches!(source, Source::Front);
    let camera = !matches!(source, Source::Mic);
    let (sender, mut orientation) = tokio::sync::watch::channel(if front { 270 } else { 90 });
    // Drop this future with the WebSocket, including during a failed startup.
    let listen = async {
        if camera {
            let _ = angles(&serial, front, sender).await;
        }
        std::future::pending::<()>().await
    };
    let send = async {
        let mut input = open(&mgr, &serial, source).await?;
        let mut last = None;
        loop {
            if camera {
                let degrees = *orientation.borrow_and_update();
                if last != Some(degrees) {
                    let msg = serde_json::json!({"type":"orientation","degrees":degrees});
                    timeout(
                        Duration::from_secs(5),
                        tx.send(Message::Text(msg.to_string().into())),
                    )
                    .await??;
                    last = Some(degrees);
                }
            }
            let msg = timeout(Duration::from_secs(12), input.next())
                .await
                .context("手机采集没有响应")??;
            timeout(Duration::from_secs(5), tx.send(msg)).await??;
        }
    };
    // Keep a pending read across client "key" requests. Cancelling read_exact
    // partway through a packet would lose alignment. Cameras use a 1s GOP.
    let result: Result<()> = tokio::select! {
        r=send => r,
        _=listen => Ok(()),
        _=async {while let Some(Ok(msg))=rx.next().await { if msg.is_close(){break} }}=>Ok(()),
    };
    if let Err(error) = result {
        let msg = serde_json::json!({"type":"error","message":error.to_string()});
        let _ = tx.send(Message::Text(msg.to_string().into())).await;
    }
    Ok(())
}
