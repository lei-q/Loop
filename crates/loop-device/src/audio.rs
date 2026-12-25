//! 手机声音在电脑上播放.
//!
//! A second scrcpy-server on the phone, audio only (`video=false audio=true control=false`),
//! so the picture and the controls are untouched when sound is switched on or off. It captures
//! what the phone plays (Android 11+; the phone's own speaker goes quiet meanwhile) as raw PCM
//! (s16le, 48 kHz, stereo) and this module plays it on the computer's default output (cpal).
//! One phone at a time: switching to another stops the first.

use crate::adb;
use anyhow::{Context, Result, anyhow, bail};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::net::TcpStream;
use tokio_util::sync::CancellationToken;

const RATE: u32 = 48_000;
const CHANNELS: usize = 2;
/// Keep at most this much audio queued (drop the oldest beyond it: latency stays low).
const MAX_QUEUE: usize = RATE as usize * CHANNELS * 3 / 10;
/// scrcpy's codec id for raw PCM ("raw" in ASCII).
const CODEC_RAW: u32 = 0x0072_6177;

/// Samples waiting to be played (interleaved stereo, -1.0..1.0).
type Queue = Arc<Mutex<VecDeque<f32>>>;

struct Playing {
    serial: String,
    cancel: CancellationToken,
    /// Set when the stream ended by itself (phone gone, server exited), with why.
    ended: Arc<Mutex<Option<String>>>,
    /// PCM bytes received so far, and how many were not silence.
    stats: Arc<Stats>,
}

pub struct Stats {
    pub bytes: std::sync::atomic::AtomicU64,
    pub loud_samples: std::sync::atomic::AtomicU64,
    speech: tokio::sync::broadcast::Sender<SpeechFrame>,
}

/// Local receipt time and source packet PTS. Each subscriber belongs to one playback only.
#[derive(Clone)]
pub struct SpeechFrame {
    pub pcm: Arc<[u8]>,
    pub pts_us: u64,
    pub received_ms: u64,
}

impl Default for Stats {
    fn default() -> Self {
        Self {
            bytes: Default::default(),
            loud_samples: Default::default(),
            speech: tokio::sync::broadcast::channel(128).0,
        }
    }
}

/// The one phone whose sound is playing on this computer.
pub struct AudioPlayer {
    server_jar: PathBuf,
    cur: Mutex<Option<Playing>>,
}

impl AudioPlayer {
    pub fn new(server_jar: PathBuf) -> Arc<AudioPlayer> {
        Arc::new(AudioPlayer {
            server_jar,
            cur: Mutex::new(None),
        })
    }

    /// The phone being listened to, if its stream is still going.
    pub fn current(&self) -> Option<String> {
        let g = self.cur.lock().unwrap();
        g.as_ref()
            .filter(|p| !p.cancel.is_cancelled())
            .map(|p| p.serial.clone())
    }

    /// Why the last stream stopped by itself (shown once in the UI).
    pub fn take_error(&self) -> Option<String> {
        let g = self.cur.lock().unwrap();
        g.as_ref()
            .filter(|p| p.cancel.is_cancelled())
            .and_then(|p| p.ended.lock().unwrap().take())
    }

    pub fn stop(&self) {
        if let Some(p) = self.cur.lock().unwrap().take() {
            p.cancel.cancel();
        }
    }

    pub fn speech_frames(
        &self,
        serial: &str,
    ) -> Result<(
        tokio::sync::broadcast::Receiver<SpeechFrame>,
        CancellationToken,
    )> {
        let current = self.cur.lock().unwrap();
        let playing = current
            .as_ref()
            .filter(|p| p.serial == serial && !p.cancel.is_cancelled())
            .context("请先在电脑上播放这部手机的声音")?;
        Ok((playing.stats.speech.subscribe(), playing.cancel.clone()))
    }

    /// Play `serial`'s sound here (stops any other phone's). Returns once sound is flowing,
    /// or with the reason it can't (old Android, no output device…).
    pub async fn start(self: &Arc<Self>, serial: &str) -> Result<()> {
        let cancel = CancellationToken::new();
        let ended = Arc::new(Mutex::new(None));
        let stats = Arc::new(Stats::default());
        let previous = self.cur.lock().unwrap().replace(Playing {
            serial: serial.to_string(),
            cancel: cancel.clone(),
            ended: ended.clone(),
            stats: stats.clone(),
        });
        if let Some(previous) = previous {
            previous.cancel.cancel();
        }
        match self
            .open(serial, cancel.clone(), ended.clone(), stats)
            .await
        {
            Ok(()) if cancel.is_cancelled() => bail!("手机声音已停止或切换"),
            Ok(()) => Ok(()),
            Err(e) => {
                cancel.cancel();
                *ended.lock().unwrap() = None;
                Err(e)
            }
        }
    }

    /// (bytes received, samples above the noise floor) of the current stream.
    pub fn stats(&self) -> (u64, u64) {
        let g = self.cur.lock().unwrap();
        g.as_ref()
            .map(|p| {
                (
                    p.stats.bytes.load(Ordering::Relaxed),
                    p.stats.loud_samples.load(Ordering::Relaxed),
                )
            })
            .unwrap_or((0, 0))
    }

    async fn open(
        &self,
        serial: &str,
        cancel: CancellationToken,
        ended: Arc<Mutex<Option<String>>>,
        stats: Arc<Stats>,
    ) -> Result<()> {
        let sdk: u32 = adb::run_serial(serial, &["shell", "getprop ro.build.version.sdk"])
            .await?
            .trim()
            .parse()
            .unwrap_or(0);
        if sdk > 0 && sdk < 30 {
            bail!(
                "这部手机是 Android {}，要 Android 11 及以上才能把声音传到电脑",
                android_of(sdk)
            );
        }
        adb::run_serial(
            serial,
            &[
                "push",
                &self.server_jar.to_string_lossy(),
                crate::scrcpy::DEVICE_SERVER_PATH,
            ],
        )
        .await
        .context("push scrcpy-server")?;
        let scid: u32 = rand::random::<u32>() & 0x7fff_ffff;
        let socket = format!("localabstract:scrcpy_{scid:08x}");
        let port: u16 = adb::run_serial(serial, &["forward", "tcp:0", &socket])
            .await?
            .trim()
            .parse()
            .context("parse forwarded port")?;
        let res = tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(anyhow!("已停止播放")),
            result = tokio::time::timeout(Duration::from_secs(20), self.connect(serial, scid, port, cancel.clone(), ended, stats)) =>
                result.unwrap_or_else(|_| Err(anyhow!("等待手机声音服务超时"))),
        };
        let _ = adb::run_serial(serial, &["forward", "--remove", &format!("tcp:{port}")]).await;
        res
    }

    async fn connect(
        &self,
        serial: &str,
        scid: u32,
        port: u16,
        cancel: CancellationToken,
        ended: Arc<Mutex<Option<String>>>,
        stats: Arc<Stats>,
    ) -> Result<()> {
        let server: Vec<String> = vec![
            format!("CLASSPATH={}", crate::scrcpy::DEVICE_SERVER_PATH),
            "app_process".into(),
            "/".into(),
            "com.genymobile.scrcpy.Server".into(),
            crate::scrcpy::SERVER_VERSION.into(),
            format!("scid={scid:08x}"),
            "log_level=info".into(),
            "tunnel_forward=true".into(),
            "video=false".into(),
            "audio=true".into(),
            "control=false".into(),
            "audio_codec=raw".into(),
            "cleanup=false".into(),
        ];
        let as_shell = crate::scrcpy::adbd_is_root(serial).await;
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
            .kill_on_drop(true)
            .spawn()
            .context("spawn scrcpy-server (audio)")?;
        // Its log says why capture failed ("audio capture … not supported").
        let log_tail = Arc::new(Mutex::new(Vec::<String>::new()));
        for out in [
            child
                .stdout
                .take()
                .map(|o| Box::new(o) as Box<dyn tokio::io::AsyncRead + Unpin + Send>),
            child.stderr.take().map(|e| Box::new(e) as Box<_>),
        ]
        .into_iter()
        .flatten()
        {
            let (tag, tail) = (serial.to_string(), log_tail.clone());
            tokio::spawn(async move {
                let mut lines = BufReader::new(out).lines();
                while let Ok(Some(l)) = lines.next_line().await {
                    log::info!("[audio {tag}] {l}");
                    let mut t = tail.lock().unwrap();
                    t.push(l);
                    if t.len() > 8 {
                        t.remove(0);
                    }
                }
            });
        }
        let mut sock = None;
        for _ in 0..100 {
            if let Ok(Some(_)) = child.try_wait() {
                bail!(
                    "手机上的声音服务没有启动：{}",
                    log_tail.lock().unwrap().join(" / ")
                );
            }
            if let Ok(mut s) = TcpStream::connect(("127.0.0.1", port)).await {
                let mut b = [0u8; 1];
                if let Ok(Ok(1)) =
                    tokio::time::timeout(Duration::from_millis(500), s.read(&mut b)).await
                {
                    sock = Some(s);
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let mut sock = sock.ok_or_else(|| anyhow!("连不上手机上的声音服务"))?;
        let mut name = [0u8; 64];
        sock.read_exact(&mut name)
            .await
            .context("read device meta")?;
        let mut codec = [0u8; 4];
        sock.read_exact(&mut codec)
            .await
            .context("read audio codec")?;
        match u32::from_be_bytes(codec) {
            CODEC_RAW => {}
            0 => bail!("这部手机不让录制系统声音（需要 Android 11+，有的品牌还关掉了这个能力）"),
            1 => bail!(
                "手机上的声音采集出错了：{}",
                log_tail.lock().unwrap().join(" / ")
            ),
            c => bail!("不认识的声音格式 {c:#x}"),
        }

        let queue: Queue = Arc::new(Mutex::new(VecDeque::with_capacity(MAX_QUEUE)));
        let out = Output::start(queue.clone(), cancel.clone())?;

        // Reader: frames of [pts+flags u64][size u32][PCM s16le].
        let tag = serial.to_string();
        tokio::spawn(async move {
            let _out = out; // the output thread lives as long as this task
            let reason: Option<String> = async {
                let mut head = [0u8; 12];
                let mut buf = vec![];
                loop {
                    tokio::select! {
                        r = sock.read_exact(&mut head) => { if r.is_err() { return Some("手机断开了".to_string()); } }
                        _ = cancel.cancelled() => return None,
                    }
                    let size = u32::from_be_bytes(head[8..12].try_into().unwrap()) as usize;
                    if size > 1 << 20 {
                        return Some("声音数据不对".to_string());
                    }
                    buf.resize(size, 0);
                    tokio::select! {
                        _ = cancel.cancelled() => return None,
                        r = sock.read_exact(&mut buf) => if r.is_err() { return Some("手机断开了".to_string()); }
                    }
                    if u64::from_be_bytes(head[0..8].try_into().unwrap()) >> 63 == 1 {
                        continue; // config packet (none for raw, but be safe)
                    }
                    stats.bytes.fetch_add(buf.len() as u64, Ordering::Relaxed);
                    let loud = buf.as_chunks::<2>().0.iter().filter(|c| i16::from_le_bytes([c[0], c[1]]).unsigned_abs() > 64).count();
                    stats.loud_samples.fetch_add(loud as u64, Ordering::Relaxed);
                    push_pcm(&queue, &buf);
                    if stats.speech.receiver_count() > 0 {
                        let pts_us = u64::from_be_bytes(head[0..8].try_into().unwrap()) & ((1u64 << 62) - 1);
                        let received_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
                            .unwrap_or_default().as_millis() as u64;
                        let _ = stats.speech.send(SpeechFrame { pcm: Arc::from(buf.as_slice()), pts_us, received_ms });
                    }
                }
            }
            .await;
            if let Some(r) = &reason {
                log::info!("audio {tag}: {r}");
            }
            *ended.lock().unwrap() = reason;
            cancel.cancel();
            let _ = child.kill().await;
        });
        Ok(())
    }
}

fn android_of(sdk: u32) -> &'static str {
    match sdk {
        29 => "10",
        28 => "9",
        26 | 27 => "8",
        _ => "7 或更早",
    }
}

/// s16le stereo → f32 into the queue, dropping the oldest when too much is waiting.
fn push_pcm(q: &Queue, pcm: &[u8]) {
    let mut g = q.lock().unwrap();
    for c in pcm.as_chunks::<2>().0 {
        g.push_back(i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0);
    }
    let over = g.len().saturating_sub(MAX_QUEUE);
    if over > 0 {
        // Whole frames only, so left and right stay in place.
        g.drain(
            ..over - over % CHANNELS
                + if !over.is_multiple_of(CHANNELS) {
                    CHANNELS
                } else {
                    0
                },
        );
    }
}

/// The computer's output: a cpal stream on its own thread (cpal streams are not `Send` on
/// every platform), fed from the queue, resampled to the device rate and channel count.
struct Output {
    stop: Arc<AtomicBool>,
}

impl Drop for Output {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

impl Output {
    fn start(queue: Queue, cancel: CancellationToken) -> Result<Output> {
        let stop = Arc::new(AtomicBool::new(false));
        let (tx, rx) = std::sync::mpsc::channel::<Result<()>>();
        let st = stop.clone();
        std::thread::Builder::new()
            .name("loop-audio".into())
            .spawn(move || {
                let built = (|| -> Result<cpal::Stream> {
                    let host = cpal::default_host();
                    let dev = host
                        .default_output_device()
                        .ok_or_else(|| anyhow!("这台电脑没有可用的扬声器或耳机"))?;
                    let cfg = dev
                        .default_output_config()
                        .context("读不到电脑的声音输出设置")?;
                    let rate = cfg.sample_rate().0 as f64;
                    let ch = cfg.channels() as usize;
                    let step = RATE as f64 / rate;
                    let mut pos = 0.0f64; // fractional read position, in frames
                    let mut last = [0.0f32; CHANNELS];
                    let stream_cfg: cpal::StreamConfig = cfg.clone().into();
                    let q = queue.clone();
                    let mut fill = move |out: &mut [f32]| {
                        let mut g = q.lock().unwrap();
                        for frame in out.chunks_mut(ch) {
                            let whole = pos as usize;
                            let frac = (pos - whole as f64) as f32;
                            let avail = g.len() / CHANNELS;
                            let s = if whole + 1 < avail {
                                let a = [g[whole * 2], g[whole * 2 + 1]];
                                let b = [g[whole * 2 + 2], g[whole * 2 + 3]];
                                [a[0] + (b[0] - a[0]) * frac, a[1] + (b[1] - a[1]) * frac]
                            } else {
                                // Ran dry: fade what was playing instead of clicking.
                                [last[0] * 0.9, last[1] * 0.9]
                            };
                            last = s;
                            for (i, o) in frame.iter_mut().enumerate() {
                                *o = if ch == 1 {
                                    (s[0] + s[1]) * 0.5
                                } else if i < 2 {
                                    s[i]
                                } else {
                                    0.0
                                };
                            }
                            if whole + 1 < avail {
                                pos += step;
                            }
                        }
                        let used = (pos as usize).min(g.len() / CHANNELS);
                        g.drain(..used * CHANNELS);
                        pos -= used as f64;
                    };
                    let err = |e| log::warn!("audio output: {e}");
                    let stream = match cfg.sample_format() {
                        cpal::SampleFormat::F32 => dev.build_output_stream(
                            &stream_cfg,
                            move |o: &mut [f32], _| fill(o),
                            err,
                            None,
                        )?,
                        cpal::SampleFormat::I16 => {
                            let mut f = fill;
                            let mut tmp = vec![];
                            dev.build_output_stream(
                                &stream_cfg,
                                move |o: &mut [i16], _| {
                                    tmp.resize(o.len(), 0.0);
                                    f(&mut tmp);
                                    for (d, s) in o.iter_mut().zip(&tmp) {
                                        *d = (s.clamp(-1.0, 1.0) * 32767.0) as i16;
                                    }
                                },
                                err,
                                None,
                            )?
                        }
                        f => bail!("不支持的输出格式 {f:?}"),
                    };
                    stream.play()?;
                    Ok(stream)
                })();
                match built {
                    Ok(stream) => {
                        let _ = tx.send(Ok(()));
                        while !st.load(Ordering::SeqCst) && !cancel.is_cancelled() {
                            std::thread::sleep(Duration::from_millis(100));
                        }
                        drop(stream);
                    }
                    Err(e) => {
                        let _ = tx.send(Err(e));
                    }
                }
            })
            .context("start audio thread")?;
        rx.recv_timeout(Duration::from_secs(5))
            .map_err(|_| anyhow!("打开电脑的声音输出超时"))??;
        Ok(Output { stop })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires two authorized Android 11+ devices and an output device"]
    async fn switch_and_stop_audio_without_recording() -> Result<()> {
        let jar = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../src-tauri/resources/scrcpy-server");
        let player = AudioPlayer::new(jar);
        let mut previous: Option<CancellationToken> = None;
        for var in ["LOOP_AUDIO_PHONE_A", "LOOP_AUDIO_PHONE_B"] {
            let serial = std::env::var(var)?;
            player.start(&serial).await?;
            if let Some(token) = previous {
                assert!(token.is_cancelled());
            }
            assert_eq!(player.current().as_deref(), Some(serial.as_str()));
            assert!(player.speech_frames("different").is_err());
            let (mut frames, cancel) = player.speech_frames(&serial)?;
            previous = Some(cancel);
            let frame = tokio::time::timeout(Duration::from_secs(5), frames.recv()).await??;
            assert!(!frame.pcm.is_empty() && frame.pcm.len().is_multiple_of(4));
            assert!(player.stats().0 > 0);
        }
        player.stop();
        assert!(previous.unwrap().is_cancelled());
        assert!(player.current().is_none());
        tokio::time::sleep(Duration::from_millis(500)).await;
        Ok(())
    }

    #[test]
    fn queue_keeps_frames_whole_and_bounded() {
        let q: Queue = Arc::default();
        let frame = |l: i16, r: i16| [l.to_le_bytes(), r.to_le_bytes()].concat();
        push_pcm(&q, &[frame(16384, -16384), frame(0, 32767)].concat());
        assert_eq!(
            q.lock().unwrap().iter().copied().collect::<Vec<_>>(),
            vec![0.5, -0.5, 0.0, 32767.0 / 32768.0]
        );
        let big: Vec<u8> = (0..MAX_QUEUE + 3)
            .flat_map(|i| frame(i as i16, 0))
            .collect();
        push_pcm(&q, &big);
        let g = q.lock().unwrap();
        assert!(g.len() <= MAX_QUEUE && g.len().is_multiple_of(CHANNELS));
    }
}
