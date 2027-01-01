//! Key frames of a video, for a chat model that takes pictures but not videos.
//!
//! A message with a video along has to leave the pi loop (it carries text and images only), and
//! with it the skills, external tools and hooks. Frames spread over the video keep it there: the
//! model sees what is on screen, but hears nothing, and is told so.
//!
//! Needs `ffmpeg` and `ffprobe` (looked up the way MCP servers are: in the user's login PATH, since
//! an app opened from the Finder has a short one). Without them there are no frames and the caller
//! goes on as it did before.

use anyhow::{Context, Result, bail, ensure};
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// At least this many frames, however short the video.
pub const MIN_FRAMES: usize = 4;
/// At most this many: each is a picture in the model's request.
pub const MAX_FRAMES: usize = 10;
/// About one frame per this many seconds in between.
pub const SECONDS_PER_FRAME: f64 = 6.0;
/// Longest side of a frame, in pixels (never scaled up).
const EDGE: u32 = 768;
/// One ffmpeg / ffprobe run may take this long.
const RUN_LIMIT: Duration = Duration::from_secs(20);

pub struct Frame {
    /// Seconds into the video.
    pub at: f64,
    pub jpeg: Vec<u8>,
}

pub struct Frames {
    pub duration: f64,
    pub frames: Vec<Frame>,
}

/// Where a program of ffmpeg's family is, if it is on this computer.
fn find(name: &str) -> Option<PathBuf> {
    crate::ext_mcp::which(name, &crate::ext_mcp::login_path())
}

/// When in the video the frames are taken: the middle of equal parts, so the first and last
/// frame are not the black ones at the very start and end. A video of unknown length gets one.
pub fn frame_times(duration: f64) -> Vec<f64> {
    if duration.is_nan() || duration <= 0.0 {
        return vec![0.0];
    }
    let n = ((duration / SECONDS_PER_FRAME).ceil() as usize).clamp(MIN_FRAMES, MAX_FRAMES);
    (0..n)
        .map(|i| duration * (i as f64 + 0.5) / n as f64)
        .collect()
}

/// `1:05` or `1:02:03`.
pub fn clock(secs: f64) -> String {
    let s = secs.max(0.0).round() as u64;
    if s >= 3600 {
        format!("{}:{:02}:{:02}", s / 3600, s % 3600 / 60, s % 60)
    } else {
        format!("{}:{:02}", s / 60, s % 60)
    }
}

/// Run a program, wait at most [`RUN_LIMIT`], and take what it printed to stdout.
fn run(program: &Path, args: &[String]) -> Result<Vec<u8>> {
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // Avoid console flashes while loading poster grids.
    }
    let mut child = command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .with_context(|| format!("启动不了 {}", program.display()))?;
    let mut out = child.stdout.take().context("读不到输出")?;
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = out.read_to_end(&mut buf);
        buf
    });
    let start = Instant::now();
    let ok = loop {
        match child.try_wait()? {
            Some(status) => break status.success(),
            None if start.elapsed() < RUN_LIMIT => std::thread::sleep(Duration::from_millis(15)),
            None => {
                let _ = child.kill();
                let _ = child.wait();
                bail!("处理视频用了太久，已经停下");
            }
        }
    };
    let buf = reader.join().map_err(|_| anyhow::anyhow!("读输出出错"))?;
    ensure!(ok, "{} 没能处理这个文件", program.display());
    Ok(buf)
}

fn duration_of(ffprobe: &Path, file: &Path) -> Result<f64> {
    let args = [
        "-v",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-show_entries",
        "format=duration",
        "-of",
        "default=nw=1:nk=1",
    ]
    .iter()
    .map(|s| s.to_string())
    .chain([file.to_string_lossy().into_owned()])
    .collect::<Vec<_>>();
    let text = String::from_utf8_lossy(&run(ffprobe, &args)?)
        .trim()
        .to_string();
    text.parse::<f64>()
        .map_err(|_| anyhow::anyhow!("读不出视频的时长（{text:?}）"))
}

fn frame_at(ffmpeg: &Path, file: &Path, at: f64) -> Result<Vec<u8>> {
    let args: Vec<String> = [
        "-v",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-ss",
        &format!("{at:.2}"),
        "-i",
        &file.to_string_lossy(),
        "-frames:v",
        "1",
        "-vf",
        &format!("scale='min({EDGE},iw)':'min({EDGE},ih)':force_original_aspect_ratio=decrease"),
        "-q:v",
        "5",
        "-f",
        "image2pipe",
        "-c:v",
        "mjpeg",
        "pipe:1",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    run(ffmpeg, &args)
}

/// One bounded JPEG for HEIC images and large photos. The original stays on disk.
pub fn still(file: &Path) -> Result<Vec<u8>> {
    let ffmpeg = find("ffmpeg").ok_or_else(|| anyhow::anyhow!("此格式需要 ffmpeg 才能生成预览"))?;
    let pic = frame_at(&ffmpeg, file, 0.0)?;
    ensure!(
        !pic.is_empty() && pic.len() <= 8 * 1024 * 1024,
        "无法生成预览"
    );
    Ok(pic)
}

/// Frames of `file`. `None`: no ffmpeg here, so nothing could be tried. An error: the video itself
/// could not be read (not a video, damaged, no picture at all).
pub fn extract(file: &Path) -> Result<Option<Frames>> {
    let (Some(ffmpeg), Some(ffprobe)) = (find("ffmpeg"), find("ffprobe")) else {
        return Ok(None);
    };
    let duration = duration_of(&ffprobe, file).unwrap_or(0.0);
    let mut frames = vec![];
    for at in frame_times(duration) {
        // A frame that cannot be had (a seek past what the file really holds) is left out.
        if let Ok(jpeg) = frame_at(&ffmpeg, file, at)
            && jpeg.starts_with(&[0xFF, 0xD8])
        {
            frames.push(Frame { at, jpeg });
        }
    }
    ensure!(
        !frames.is_empty(),
        "读不出这个视频的画面（文件可能损坏，或不是视频）"
    );
    Ok(Some(Frames { duration, frames }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_are_spread_over_the_video_and_bounded() {
        assert_eq!(frame_times(0.0), vec![0.0]);
        assert_eq!(frame_times(f64::NAN), vec![0.0]);
        assert_eq!(frame_times(-1.0), vec![0.0]);
        assert_eq!(frame_times(f64::NEG_INFINITY), vec![0.0]);
        assert_eq!(frame_times(f64::INFINITY), vec![f64::INFINITY; MAX_FRAMES]);
        // A short video still gets the minimum, in the middle of equal parts.
        let t = frame_times(10.0);
        assert_eq!(t.len(), MIN_FRAMES);
        assert_eq!(t, vec![1.25, 3.75, 6.25, 8.75]);
        // A long one is capped.
        let long = frame_times(3600.0);
        assert_eq!(long.len(), MAX_FRAMES);
        assert!(
            long.windows(2).all(|w| w[0] < w[1]) && long.iter().all(|x| *x > 0.0 && *x < 3600.0)
        );
        // In between: about one per six seconds.
        assert_eq!(frame_times(48.0).len(), 8);
    }

    #[test]
    fn clock_text() {
        assert_eq!(
            (
                clock(5.0).as_str(),
                clock(65.4).as_str(),
                clock(3723.0).as_str()
            ),
            ("0:05", "1:05", "1:02:03")
        );
    }
}
