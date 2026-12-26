//! Offline speech to text. Subscribe to one already playing phone and discard PCM after recognition.
use anyhow::{Context, Result, bail, ensure};
use loop_device::audio::SpeechFrame;
use serde::Serialize;
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tauri::{Emitter, State, WebviewWindow};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdout, Command},
    time::timeout,
};

const RATE: usize = 16000;
// 系统混音随手机媒体音量衰减。采集流只做低电平检测，增益留给离线识别器。
const SPEECH_FLOOR: u16 = 48;
#[derive(Default)]
struct Segmenter {
    first: Option<(u64, u64)>,
    start_ms: u64,
    samples: Vec<u8>,
    // Three stereo frames make one mono sample. Preserve partial groups across packets.
    sum: i32,
    count: usize,
    quiet: usize,
    voiced: usize,
    next_pts: Option<u64>,
}

struct Clip {
    start_ms: u64,
    end_ms: u64,
    pcm: Vec<u8>,
}

impl Segmenter {
    fn push(&mut self, frame: &SpeechFrame) -> Result<Vec<Clip>> {
        ensure!(frame.pcm.len() % 4 == 0, "音频帧不完整");
        let length_us = frame.pcm.len() as u64 * 1_000_000 / (48000 * 4);
        if self
            .next_pts
            .is_some_and(|ts| ts.abs_diff(frame.pts_us) > 250_000)
        {
            *self = Self::default();
        }
        self.next_pts = Some(frame.pts_us.saturating_add(length_us));
        let (source, wall) = *self.first.get_or_insert((
            frame.pts_us,
            frame.received_ms.saturating_sub(length_us / 1000),
        ));
        let packet_ms = wall + frame.pts_us.saturating_sub(source) / 1000;
        let mut ready = Vec::new();
        for (i, bytes) in frame.pcm.chunks_exact(2).enumerate() {
            self.sum += i16::from_le_bytes([bytes[0], bytes[1]]) as i32;
            self.count += 1;
            if self.count != 6 {
                continue;
            }
            let value = (self.sum / 6) as i16;
            self.sum = 0;
            self.count = 0;
            if self.samples.is_empty() {
                self.start_ms = packet_ms + i as u64 / 96;
            }
            self.samples.extend_from_slice(&value.to_le_bytes());
            if value.unsigned_abs() > SPEECH_FLOOR {
                self.quiet = 0;
                self.voiced += 1;
            } else {
                self.quiet += 1;
            }
            let n = self.samples.len() / 2;
            if n >= RATE * 8 || (n >= RATE && self.quiet >= RATE / 2) {
                if let Some(clip) = self.flush() {
                    ready.push(clip);
                }
            }
        }
        Ok(ready)
    }
    fn flush(&mut self) -> Option<Clip> {
        let pcm = std::mem::take(&mut self.samples);
        let voice = std::mem::take(&mut self.voiced);
        self.quiet = 0;
        if voice < 320 || pcm.len() < RATE / 2 {
            return None;
        }
        Some(Clip {
            start_ms: self.start_ms,
            end_ms: self.start_ms + pcm.len() as u64 / 32,
            pcm,
        })
    }
}

struct Recognizer {
    child: Child,
    lines: Lines<BufReader<ChildStdout>>,
}

impl Recognizer {
    async fn start(settings: &Path) -> Result<Self> {
        let home = settings.parent().context("找不到配置目录")?;
        let python = std::env::var_os("LOOP_ASR_PYTHON")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                home.join(if cfg!(windows) {
                    "sma/venv/Scripts/python.exe"
                } else {
                    "sma/venv/bin/python"
                })
            });
        let dir = std::env::var_os("LOOP_ASR_MODEL")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("asr"));
        ensure!(
            python.is_absolute() && python.is_file(),
            "本地转写需要安装 sherpa-onnx 的 Python 环境，请配置 LOOP_ASR_PYTHON"
        );
        ensure!(
            dir.join("model.int8.onnx").is_file() && dir.join("tokens.txt").is_file(),
            "未找到本地 SenseVoice 模型，请将模型和词表放入设置目录的 asr 文件夹"
        );
        let mut cmd = Command::new(python);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let mut child = cmd
            .args(["-I", "-u", "-c", include_str!("phone_speech.py")])
            .arg(dir)
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .context("无法启动本地转写进程")?;
        let mut lines = BufReader::new(child.stdout.take().context("无法读取本地转写")?).lines();
        let ready = timeout(Duration::from_secs(25), lines.next_line())
            .await
            .context("本地转写启动超时")??;
        ensure!(
            ready.as_deref() == Some("ready"),
            "语音模型加载失败，请检查模型、词表及 sherpa-onnx 环境"
        );
        Ok(Self { child, lines })
    }
    async fn text(&mut self, clip: &Clip) -> Result<String> {
        timeout(Duration::from_secs(20), async {
            let stdin = self.child.stdin.as_mut().context("转写已停止")?;
            stdin
                .write_all(&(clip.pcm.len() as u32).to_le_bytes())
                .await?;
            stdin.write_all(&clip.pcm).await?;
            let line = self
                .lines
                .next_line()
                .await?
                .context("本地转写进程已退出")?;
            let text: String = serde_json::from_str(&line).context("本地转写输出无效")?;
            Ok(text)
        })
        .await
        .context("本地转写超时")?
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Caption {
    start_ms: u64,
    end_ms: u64,
    text: String,
}

#[tauri::command]
pub async fn loop_phone_speech(
    window: WebviewWindow,
    state: State<'_, crate::AppState>,
    serial: String,
    request_id: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("请在手机设备页发起转写".into());
    }
    let (_session, stop) = crate::diagnose::Inspection::start(request_id.clone())?;
    let event = format!("loop://speech/{request_id}");
    let (mut rx, switched) = state
        .audio
        .speech_frames(&serial)
        .map_err(|e| e.to_string())?;
    let mut segmenter = Segmenter::default();
    let recognize = async {
        let mut recognizer = tokio::select! {
            biased;
            _ = stop.cancelled() => return Ok(()),
            result = Recognizer::start(&state.engine.paths.settings) => result?,
        };
        // Ignore queued audio from model initialization rather than emitting stale frames.
        rx = rx.resubscribe();
        window.emit_to(window.label(), &event, "ready")?;
        loop {
            let clips = tokio::select! {
                biased;
                _=stop.cancelled()=>segmenter.flush().into_iter().collect(),
                next=rx.recv()=>match next {
                    Ok(frame)=>segmenter.push(&frame)?,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_))=>bail!("本机处理落后，已停止转写，请稍后重试"),
                    Err(_)=>break,
                }
            };
            for clip in clips {
                let text = recognizer.text(&clip).await?;
                if !text.is_empty() && !switched.is_cancelled() {
                    window.emit_to(
                        window.label(),
                        &event,
                        Caption {
                            start_ms: clip.start_ms,
                            end_ms: clip.end_ms,
                            text,
                        },
                    )?;
                }
            }
            if stop.is_cancelled() {
                break;
            }
        }
        Ok::<_, anyhow::Error>(())
    };
    tokio::select! {
        biased;
        _=switched.cancelled()=>Err("声音已停止或切换，转写已结束".into()),
        result=recognize=>result.map_err(|e|e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn frame(data: &[u8], pts_us: u64) -> SpeechFrame {
        SpeechFrame {
            pcm: data.into(),
            pts_us,
            received_ms: 10_000 + pts_us / 1000 + data.len() as u64 / 192,
        }
    }
    #[test]
    fn stereo_downmix_is_continuous_and_aligned() -> Result<()> {
        let mut segments = Segmenter::default();
        let stereo = [1000i16.to_le_bytes(), 3000i16.to_le_bytes()]
            .concat()
            .repeat(48000);
        assert!(segments.push(&frame(&stereo[..4], 0))?.is_empty());
        segments.push(&frame(&stereo[4..], 21))?;
        let clips = segments.push(&frame(&vec![0; 96000], 1_000_000))?;
        assert_eq!(clips.len(), 1);
        assert_eq!(clips[0].pcm.len(), 48000);
        assert_eq!(&clips[0].pcm[..2], &2000i16.to_le_bytes());
        assert_eq!((clips[0].start_ms, clips[0].end_ms), (10_000, 11_500));
        assert!(
            segments
                .push(&frame(&vec![0; 192000], 1_500_000))?
                .is_empty()
        );
        assert!(segments.flush().is_none());
        Ok(())
    }

    #[test]
    fn quiet_system_mix_is_segmented_but_background_noise_is_not() -> Result<()> {
        for (level, expected) in [(12i16, 0), (80i16, 1)] {
            let mut segments = Segmenter::default();
            let samples = level.to_le_bytes().repeat(96_000);
            assert!(segments.push(&frame(&samples, 0))?.is_empty());
            let clips = segments.push(&frame(&[0; 96_000], 1_000_000))?;
            assert_eq!(clips.len(), expected);
        }
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires a dedicated Android 11+ fixture playing repeated synthetic Mandarin and a local SenseVoice model"]
    async fn streamed_mandarin() -> Result<()> {
        use loop_device::audio::AudioPlayer;
        let serial = std::env::var("LOOP_AUDIO_PHONE_A")?;
        let mut recognizer = Recognizer::start(&loop_core::settings::path()).await?;
        let player = AudioPlayer::new(
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/scrcpy-server"),
        );
        player.start(&serial).await?;
        let (mut frames, stopped) = player.speech_frames(&serial)?;
        eprintln!("speech-fixture-ready");
        let mut count = 0;
        let mut recognized = 0;
        let mut previous = 0;
        let mut segments = Segmenter::default();
        let result = timeout(Duration::from_secs(28), async {
            while recognized < 2 {
                let frame = frames.recv().await?;
                for clip in segments.push(&frame)? {
                    ensure!(
                        clip.start_ms + 1 >= previous && clip.end_ms > clip.start_ms,
                        "音频时间不连续"
                    );
                    previous = clip.end_ms;
                    count += 1;
                    let text = recognizer.text(&clip).await?;
                    if text.contains("语音识别") && text.contains("下载") {
                        recognized += 1;
                    }
                }
            }
            Ok::<_, anyhow::Error>(())
        })
        .await;
        let (bytes, loud) = player.stats();
        player.stop();
        ensure!(stopped.is_cancelled() && player.current().is_none());
        tokio::time::sleep(Duration::from_millis(700)).await;
        eprintln!(
            "streamed bytes={bytes} loud_samples={loud} segments={count} recognized={recognized}"
        );
        result.context("未取得两段匹配的测试语音")??;
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires a local SenseVoice model and synthetic 48 kHz stereo PCM"]
    async fn offline_mandarin() -> Result<()> {
        let mut recognizer = Recognizer::start(&loop_core::settings::path()).await?;
        let bytes = std::fs::read(std::env::var("LOOP_TEST_SPEECH_PCM")?)?;
        let mut segments = Segmenter::default();
        let mut clips = segments.push(&frame(&bytes, 0))?;
        clips.extend(segments.flush());
        let mut transcript = String::new();
        for clip in clips {
            transcript.push_str(&recognizer.text(&clip).await?);
        }
        assert!(transcript.contains("语音识别") && transcript.contains("下载"));
        Ok(())
    }
}
