//! The resolver proposes public URLs. The host owns redirects, file names and quotas.
use super::*;
use crate::creative::videos::{Temporary, command};
use loop_core::ext_mcp::{login_path, which};
use std::{path::Path, process::Stdio};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[derive(Default)]
struct Budget {
    metadata: usize,
    media: u64,
    pages: usize,
}

impl Budget {
    async fn fetch(&mut self, req: &Value, video: &Path, audio: &Path) -> Result<Value> {
        let mode = req["mode"].as_str().context("missing")?;
        let url = Url::parse(
            req["url"]
                .as_str()
                .filter(|s| s.len() <= 16384)
                .context("missing")?,
        )?;
        let (url, mut res, mime) = timeout(Duration::from_secs(20), response(url, true)).await??;
        let hls = mime.contains("mpegurl") || url.path().to_ascii_lowercase().ends_with(".m3u8");
        let media = mime.starts_with("video/")
            || mime.starts_with("application/octet-stream")
            || (mime.is_empty()
                && ["mp4", "mov", "webm", "mkv"]
                    .contains(&url.path().rsplit('.').next().unwrap_or("")));
        if hls || mode == "metadata" || (mode == "page" && !media) {
            self.pages += 1;
            ensure!(self.pages <= 40 && (hls || !media), "missing");
            let mut bytes = Vec::new();
            while let Some(chunk) = res.chunk().await? {
                self.metadata += chunk.len();
                ensure!(
                    self.metadata <= 24_000_000 && bytes.len() + chunk.len() <= 4_000_000,
                    "missing"
                );
                bytes.extend_from_slice(&chunk);
            }
            if bytes.starts_with(&[0x1f, 0x8b]) {
                let mut decoded = Vec::new();
                flate2::read::GzDecoder::new(bytes.as_slice())
                    .take(4_000_000)
                    .read_to_end(&mut decoded)?;
                bytes = decoded;
            }
            return Ok(
                json!({"url":url.as_str(),"mime":mime,"body":STANDARD.encode(bytes),"hls":hls}),
            );
        }
        ensure!(
            !mime.starts_with("text/") && !mime.contains("json") && !mime.starts_with("image/"),
            "missing"
        );
        let path = match mode {
            "page" | "video" | "video+" => video,
            "audio" | "audio+" => audio,
            _ => anyhow::bail!("missing"),
        };
        let append = mode.ends_with('+');
        let mut file = tokio::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(!append)
            .append(append)
            .open(path)
            .await?;
        let mut size = 0;
        let mut head = Vec::new();
        const MAX: u64 = 1_073_741_824;
        ensure!(
            res.content_length().unwrap_or_default() <= MAX - self.media,
            "large"
        );
        while let Some(chunk) = res.chunk().await? {
            self.media += chunk.len() as u64;
            ensure!(self.media <= MAX, "large");
            size += chunk.len();
            if head.len() < 16 {
                head.extend_from_slice(&chunk[..chunk.len().min(16 - head.len())]);
            }
            file.write_all(&chunk).await?;
        }
        ensure!(size > 0, "missing");
        if !append {
            ensure!(
                matches!(
                    head.get(4..8),
                    Some(b"ftyp" | b"moov" | b"styp" | b"free" | b"mdat")
                ) || head.starts_with(b"\x1a\x45\xdf\xa3")
                    || head.starts_with(b"FLV")
                    || head.starts_with(b"RIFF")
                    || head.starts_with(b"ID3")
                    || matches!(head.first(), Some(0x47 | 0xff)),
                "missing"
            );
        }
        file.flush().await?;
        Ok(json!({"saved":true,"url":url.as_str()}))
    }
}

async fn merge(video: &Path, audio: Option<&Path>, out: &Path) -> Result<()> {
    let exe =
        which("ffmpeg", &login_path()).context("此链接需要合并音视频，请安装 FFmpeg 后重试")?;
    let mut cmd = command(&exe);
    cmd.args(["-v", "error", "-nostdin", "-y"]);
    for path in [Some(video), audio].into_iter().flatten() {
        cmd.args([
            "-protocol_whitelist",
            "file",
            "-format_whitelist",
            "mov,mpegts,matroska,webm,flv,aac",
            "-i",
        ])
        .arg(path);
    }
    let status = cmd
        .args([
            "-map",
            "0:v:0",
            "-map",
            if audio.is_some() { "1:a:0" } else { "0:a:0?" },
            "-c:v",
            "copy",
            "-c:a",
            "aac",
            "-movflags",
            "+faststart",
            "-f",
            "mp4",
        ])
        .arg(out)
        .status()
        .await?;
    ensure!(status.success(), "音视频合并失败，请重试或关联本地视频");
    Ok(())
}

fn reason(code: &str) -> &'static str {
    match code {
        "xhs" => "小红书未公开该笔记的视频，请从 App 复制完整分享链接或关联文件",
        "douyin" => "抖音分享页未提供可读视频，请检查分享链接或关联文件",
        "bili" => "B 站未提供公开播放地址，请检查分 P、地区或观看权限",
        "network" => "原帖暂时无法访问，请检查网络或稍后重试",
        "restricted" => "平台限制访问或视频受保护，请关联有权使用的本地视频",
        "channels" => "视频号未提供可播放的视频，请在微信查看原帖或关联文件",
        "browser" => "动态帖子需要本机 Edge 或 Chrome，请安装后重试",
        "large" => "获取视频超过 1 GB，请关联本地视频",
        "live" => "直播尚未结束，请使用回放链接",
        "separate" => "此播放列表使用独立音轨，请关联本地视频",
        _ => "没有找到公开可读的视频，请核对原帖或关联本地视频",
    }
}

pub(in crate::creative) async fn save_video(
    python: &Path,
    link: &str,
    path: &Path,
) -> Result<Option<Value>> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    timeout(Duration::from_secs(900), resolve(python, link, path))
        .await
        .context("视频获取超时，请稍后重试")?
}

async fn resolve(python: &Path, link: &str, path: &Path) -> Result<Option<Value>> {
    let mut url = Url::parse(link)?;
    if let Some(id) = x::post_id(&url)
        && let Some(client) = x::client()
        && let Some(post) = x::tweet(&client, id).await
    {
        let page = reader::from_x(&post).public();
        if let Some(src) = page["content"]["blocks"]
            .as_array()
            .and_then(|a| a.iter().find_map(|b| b["video"].as_str()))
        {
            url = Url::parse(src)?;
        }
    }
    let video = Temporary(path.with_extension("video"));
    let audio = Temporary(path.with_extension("audio"));
    let mut child = command(python)
        .args([
            "-I",
            "-X",
            "utf8",
            "-c",
            include_str!("../resolve_video.py"),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .context("无法启动链接解析组件")?;
    let mut input = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut reply = json!(url.as_str());
    let mut budget = Budget::default();
    for _ in 0..2050 {
        let mut bytes = serde_json::to_vec(&reply)?;
        bytes.push(b'\n');
        input.write_all(&bytes).await?;
        input.flush().await?;
        let line = lines.next_line().await?.context("链接解析组件意外退出")?;
        let req: Value = serde_json::from_str(&line).context("链接解析结果无效")?;
        if req["done"] == true {
            ensure!(child.wait().await?.success(), "链接解析组件异常");
            if let Some(post) = req["post"].as_str().filter(|s| !s.is_empty()) {
                return Ok(Some(
                    json!({"post":post,"qr":req["qr"],"source":"视频号公开文案",
                    "duration":0,"cues":[],"captions":[],"shots":[]}),
                ));
            }
            if req["audio"] == true || req["hls"] == true {
                merge(
                    &video.0,
                    (req["audio"] == true).then_some(audio.0.as_path()),
                    path,
                )
                .await?;
            } else {
                std::fs::rename(&video.0, path)?;
            }
            return Ok(req["title"].as_str().map(|name| json!({"title":name})));
        }
        if let Some(reason_code) = req["error"].as_str() {
            anyhow::bail!("{}", reason(reason_code));
        }
        reply=budget.fetch(&req,&video.0,&audio.0).await.unwrap_or_else(|e|{
            let code=e.to_string();
            json!({"error":match code.as_str(){"missing"|"restricted"|"large"=>code.as_str(),_=>"network"}})
        });
    }
    anyhow::bail!("视频分段过多，请关联本地视频")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    #[ignore = "requires generated test clip and ffmpeg"]
    async fn merge_local_tracks() -> Result<()> {
        let dir = PathBuf::from(std::env::var("LOOP_VIDEO_TEST")?);
        let exe = which("ffmpeg", &login_path()).context("ffmpeg")?;
        let video = Temporary(dir.join("split-test.video"));
        let audio = Temporary(dir.join("split-test.audio"));
        let merged = Temporary(dir.join("merge-test.part"));
        let status = command(&exe)
            .args(["-y", "-i"])
            .arg(dir.join("speech.mp4"))
            .args(["-an", "-c", "copy", "-f", "mp4"])
            .arg(&video.0)
            .args(["-vn", "-c", "copy", "-f", "mp4"])
            .arg(&audio.0)
            .status()
            .await?;
        ensure!(status.success(), "split");
        merge(&video.0, Some(&audio.0), &merged.0).await?;
        let status = command(&exe)
            .arg("-i")
            .arg(&merged.0)
            .args(["-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"])
            .status()
            .await?;
        ensure!(status.success(), "tracks");
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires prepared runtime and public test links"]
    async fn public_video_links() -> Result<()> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let dir = PathBuf::from(std::env::var("LOOP_VIDEO_TEST")?);
        let python = dir.join(if cfg!(windows) {
            "runtime/Scripts/python.exe"
        } else {
            "runtime/bin/python"
        });
        for key in ["LOOP_TEST_POST", "LOOP_TEST_VIDEO", "LOOP_TEST_PAGE"] {
            let Ok(link) = std::env::var(key) else {
                continue;
            };
            let out = Temporary(dir.join(format!("test-{key}.part")));
            let post = save_video(&python, &link, &out.0).await?;
            if key == "LOOP_TEST_POST" {
                ensure!(
                    post.is_some_and(
                        |t| t["post"].as_str().is_some_and(|s| s.len() > 10) && t["qr"].is_string()
                    ) && !out.0.exists(),
                    "expected only post"
                );
            } else {
                ensure!(
                    post.as_ref().is_none_or(|m| m["post"].is_null())
                        && out.0.metadata()?.len() > 1000,
                    "expected video"
                );
            }
            println!("{key} ok");
        }
        Ok(())
    }
}
