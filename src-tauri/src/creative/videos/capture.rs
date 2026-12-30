//! User-initiated playback import. Never launch another app, touch a chat, or use the microphone.
use super::*;
use loop_device::{
    adb,
    audio::AudioPlayer,
    device::Device,
    scrcpy::{FLAG_CONFIG, FLAG_KEY, SessionManager},
};
use std::io::{BufWriter, Write};
use tokio::time::{Instant, timeout};

pub(super) struct Capture {
    pub id: i64,
    pub stop: CancellationToken,
    pub confirmed: CancellationToken,
    pub status: Value,
}

pub(super) async fn phones() -> Result<Value> {
    let devices = adb::list_devices()
        .await
        .context("未能获取手机，请检查 LOOP 的设备连接")?;
    Ok(Value::Array(devices.into_iter().filter(|d|d.state=="device").map(|d| {
        json!({"serial":d.serial,"model":d.model.unwrap_or_else(||"Android".to_string())})
    }).collect()))
}

fn finder(activity: &str) -> bool {
    let Some(name) = activity.strip_prefix("com.tencent.mm/") else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    lower.contains("finder")
        && !["chat", "comment", "publish", "search", "live", "contact"]
            .iter()
            .any(|word| lower.contains(word))
}

async fn focus(phone: &Device) -> Result<String> {
    let active = timeout(Duration::from_secs(2), phone.foreground())
        .await
        .context("手机连接超时")??
        .filter(|a| finder(a))
        .context("请在所选手机上打开微信视频号原帖，并保持在播放页")?;
    Ok(active)
}

async fn matches_post(python: &Path, phone: &Device, post: &str) -> Result<bool> {
    use tokio::io::AsyncWriteExt;
    let activity = focus(phone).await?;
    let image = phone
        .screencap()
        .await
        .context("未能核对画面，请确认手机处于视频号播放页")?;
    ensure!(focus(phone).await? == activity, "已离开播放页");
    let mut child = command(python)
        .args(["-I", "-X", "utf8", "-c", include_str!("../verify_post.py")])
        .stdin(Stdio::piped())
        .spawn()?;
    let mut input = child.stdin.take().unwrap();
    input.write_all(&serde_json::to_vec(post)?).await?;
    input.write_all(b"\n").await?;
    input.write_all(&image).await?;
    drop(input);
    let status = child.wait().await?;
    ensure!(focus(phone).await? == activity, "已离开播放页");
    Ok(status.success())
}

struct Acquired {
    serial: String,
    mgr: Arc<SessionManager>,
    audio: Arc<AudioPlayer>,
    video: bool,
    sound: bool,
}
impl Drop for Acquired {
    fn drop(&mut self) {
        if self.sound && self.audio.current().as_ref() == Some(&self.serial) {
            self.audio.stop()
        }
        if self.video {
            self.mgr.stop(&self.serial)
        }
    }
}

struct Input {
    raw: Temporary,
    sound: Temporary,
    times: Temporary,
}

impl Input {
    fn new(path: &Path) -> Self {
        Self {
            raw: Temporary(path.with_extension("h264")),
            sound: Temporary(path.with_extension("pcm")),
            times: Temporary(path.with_extension("pts")),
        }
    }
}

async fn record(
    mgr: Arc<SessionManager>,
    audio: Arc<AudioPlayer>,
    serial: String,
    seconds: u64,
    stop: CancellationToken,
    files: &Input,
    update: impl Fn(u64, bool),
) -> Result<()> {
    let phone = Device::new(&serial, mgr.clone());
    let activity = focus(&phone).await?;
    let current = audio.current();
    ensure!(
        current.as_ref().is_none_or(|s| s == &serial),
        "请先停止其他手机的声音"
    );
    let mut acquired = Acquired {
        serial: serial.clone(),
        mgr: mgr.clone(),
        audio: audio.clone(),
        video: mgr.get(&serial).is_none(),
        sound: false,
    };
    let session = mgr
        .ensure(&serial)
        .await
        .context("投屏启动失败，请检查手机是否在线并已解锁")?;
    if current.is_none() {
        acquired.sound = true;
        audio
            .start(&serial)
            .await
            .context("无法读取设备声音，请确认 Android 11 以上且允许播放声音")?;
    }
    ensure!(focus(&phone).await? == activity, "手机已离开视频号播放页");
    let (mut sound, ended) = audio.speech_frames(&serial)?;
    // Never include frames from before this request, even if the phone was already mirrored.
    let (_, mut picture) = session.subscribe();
    session.request_keyframe().await?;
    let mut raw = BufWriter::new(std::fs::File::create(&files.raw.0)?);
    let mut pcm = BufWriter::new(std::fs::File::create(&files.sound.0)?);
    let mut times = BufWriter::new(std::fs::File::create(&files.times.0)?);
    let mut base = None;
    let mut last = 0;
    let mut bytes = 0;
    let mut audible = false;
    let mut config = false;
    let mut clock = tokio::time::interval(Duration::from_millis(450));
    clock.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut started = Instant::now();
    let mut ticks = 0;
    loop {
        tokio::select! {
            biased;
            _=stop.cancelled()=>break,
            _=ended.cancelled()=>anyhow::bail!("手机声音已断开，请重试"),
            _=clock.tick()=>{
                ensure!(focus(&phone).await?==activity,"已离开原播放页，本次录制已丢弃");
                if base.is_none(){ensure!(started.elapsed().as_secs()<8,"没有收到播放画面");continue}
                let elapsed=started.elapsed().as_secs();
                update(elapsed,audible);
                if elapsed>=seconds {break}
            },
            pkt=picture.recv()=>{
                let pkt=pkt.context("投屏中断或丢帧，请重试")?;
                ensure!(pkt.len()>9,"投屏数据异常");
                if pkt[0]==FLAG_CONFIG {
                    ensure!(base.is_none(),"画面方向发生变化，请固定方向后重试");
                    config=true;
                }else{
                    if base.is_none() && (pkt[0]!=FLAG_KEY || !config){continue}
                    let pts=u64::from_be_bytes(pkt[1..9].try_into()?);
                    if base.is_none(){base=Some(pts);started=Instant::now();update(0,false);}
                    let us=pts.saturating_sub(base.unwrap()).max(last);
                    last=us+1;
                    writeln!(times,"{us}")?;
                    ticks+=1;
                }
                raw.write_all(&pkt[9..])?;
                bytes+=pkt.len();
            },
            frame=sound.recv()=>{
                let frame=frame.context("手机声音中断，请重试")?;
                if base.is_none(){continue}
                if !audible {audible=frame.pcm.chunks_exact(2).any(|b|i16::from_le_bytes([b[0],b[1]]).unsigned_abs()>128);}
                pcm.write_all(&frame.pcm)?;
                bytes+=frame.pcm.len();
            }
        }
        ensure!(bytes < 1_073_741_824, "已超过 1 GB，请缩短本次播放时长");
    }
    ensure!(
        ticks > 2 && last > 1_000_000,
        "录制时间太短，请播放视频后再结束"
    );
    ensure!(audible, "未收到设备声音，请检查播放状态和音量后重试");
    ensure!(
        focus(&phone).await? == activity,
        "播放页已切换，本次录制已丢弃"
    );
    raw.flush()?;
    pcm.flush()?;
    times.flush()?;
    Ok(())
}

async fn mux(python: &Path, path: &Path) -> Result<()> {
    ensure!(
        command(python)
            .args(["-I", "-X", "utf8", "-c", include_str!("../phone_video.py")])
            .arg(path)
            .status()
            .await?
            .success(),
        "手机音画合并失败，请保持播放方向不变后重试"
    );
    Ok(())
}

pub(super) async fn begin(
    q: &Queue,
    state: &crate::commands::AppState,
    id: i64,
    serial: String,
    seconds: u64,
) -> Result<()> {
    ensure!(q.ready(), "请先安装识别组件");
    ensure!((3..=900).contains(&seconds), "录制时限为 3 到 900 秒");
    ensure!(
        phones()
            .await?
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["serial"] == serial),
        "手机已断开"
    );
    let stop = CancellationToken::new();
    let confirmed = CancellationToken::new();
    let cancel = CancellationToken::new();
    q.with(|s|{
        ensure!(s.capture.is_none() && !s.active.contains_key(&id),"已有任务正在执行");
        let valid:bool=s.db.query_row("SELECT EXISTS(SELECT 1 FROM video WHERE id=? AND state='done'
            AND json_extract(result,'$.post') IS NOT NULL AND json_extract(result,'$.source')='视频号公开文案')",[id],|row|row.get(0))?;
        ensure!(valid,"请先打开视频号原帖结果");
        s.db.execute("UPDATE video SET error='' WHERE id=?",[id])?;
        s.capture=Some(Capture{id,stop:stop.clone(),confirmed:confirmed.clone(),status:json!({"phase":"checking"})});
        s.active.insert(id,cancel.clone());
        Ok(())
    })?;
    let (q, mgr, audio) = (q.clone(), state.mgr.clone(), state.audio.clone());
    tauri::async_runtime::spawn(async move {
        let set = |status: Value| {
            let _ = q.with(|s| {
                if let Some(c) = s.capture.as_mut().filter(|c| c.id == id) {
                    c.status = status
                }
                Ok(())
            });
        };
        let tmp = Temporary(q.dir.join(format!("{id}.part")));
        let work = async {
            let (_, data) = q.detail(id)?;
            let post = data["post"].as_str().context("缺少原帖文案")?;
            let phone = Device::new(&serial, mgr.clone());
            let player = focus(&phone).await?;
            if !matches_post(&q.python(), &phone, post).await? {
                set(json!({"phase":"verify"}));
                timeout(Duration::from_secs(40), confirmed.cancelled())
                    .await
                    .context("未确认原帖，未开始录制")?;
            }
            ensure!(focus(&phone).await? == player, "已离开原播放页");
            set(json!({"phase":"starting"}));
            let files = Input::new(&tmp.0);
            record(mgr,audio,serial,seconds,stop,&files,|elapsed,audible|{
                set(json!({"phase":"recording","elapsed":elapsed,"audible":audible,"limit":seconds}))
            }).await?;
            set(json!({"phase":"saving"}));
            mux(&q.python(), &tmp.0).await?;
            Ok::<_, anyhow::Error>(())
        };
        let result = tokio::select! {
            biased;
            _=cancel.cancelled()=>None,
            v=timeout(Duration::from_secs(seconds+80),work)=>Some(v.context("录制超时，请检查手机连接").and_then(|v|v))
        };
        let saved = q.with(|s| {
            s.capture = None;
            s.active.remove(&id);
            if cancel.is_cancelled() {
                return Ok(());
            }
            if let Some(r) = result {
                let target = q.dir.join(format!("{id}.mp4"));
                match r.and_then(|_| {
                    std::fs::rename(&tmp.0, &target).context("保存失败，请检查磁盘空间")
                }) {
                    Ok(()) => {
                        s.db.execute(
                            "UPDATE video SET state='queued',path=?,progress=0,error='' WHERE id=?",
                            params![target.to_string_lossy(), id],
                        )?;
                    }
                    Err(e) => {
                        s.db.execute(
                            "UPDATE video SET error=? WHERE id=?",
                            params![e.to_string(), id],
                        )?;
                    }
                }
            }
            Ok(())
        });
        if let Err(e) = saved {
            log::warn!("手机视频保存失败 {e}");
        }
        q.resume();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restrict_to_player() {
        assert!(finder(
            "com.tencent.mm/.plugin.finder.ui.FinderShareFeedRelUI"
        ));
        for activity in [
            "com.tencent.mm/.ui.LauncherUI",
            "com.tencent.mm/.plugin.finder.ui.FinderSearchUI",
            "com.tencent.mm/.plugin.finder.ui.FinderLiveUI",
            "com.other/.FinderUI",
        ] {
            assert!(!finder(activity));
        }
    }

    // Only run on a consenting test phone, with the exact target post already in the foreground.
    #[tokio::test]
    #[ignore = "requires explicit selection of the phone and a verified playing post"]
    async fn live_phone_playback() -> Result<()> {
        let Ok(model) = std::env::var("LOOP_TEST_PLAYING_PHONE") else {
            return Ok(());
        };
        let dir = PathBuf::from(std::env::var("LOOP_VIDEO_TEST")?);
        let python = dir.join(if cfg!(windows) {
            "runtime/Scripts/python.exe"
        } else {
            "runtime/bin/python"
        });
        let devices = adb::list_devices()
            .await?
            .into_iter()
            .filter(|d| d.state == "device" && d.model.as_ref() == Some(&model))
            .collect::<Vec<_>>();
        ensure!(devices.len() == 1, "select a unique connected test phone");
        let serial = devices[0].serial.clone();
        let jar = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/scrcpy-server");
        let mgr = SessionManager::new(jar.clone());
        let audio = AudioPlayer::new(jar);
        let phone = Device::new(&serial, mgr.clone());
        let title = std::env::var("LOOP_TEST_POST_TITLE")?;
        ensure!(
            matches_post(&python, &phone, &title).await?,
            "原帖标题未匹配，未录制"
        );
        let file = Temporary(dir.join("phone-live.part"));
        let files = Input::new(&file.0);
        let seconds = std::env::var("LOOP_TEST_PLAY_SECONDS")?.parse::<u64>()?;
        ensure!((3..=900).contains(&seconds), "invalid length");
        let run = record(
            mgr,
            audio,
            serial,
            seconds,
            CancellationToken::new(),
            &files,
            |elapsed, audible| {
                if elapsed % 10 == 0 {
                    println!("phone playback {elapsed}s audible={audible}")
                }
            },
        );
        timeout(Duration::from_secs(seconds + 30), run).await??;
        mux(&python, &file.0).await?;
        let output = command(&python)
            .args(["-I", "-X", "utf8", "-c", WORKER])
            .arg(dir.join("runtime/base"))
            .arg(&file.0)
            .stdout(Stdio::piped())
            .output()
            .await?;
        ensure!(output.status.success(), "recognition");
        let last = String::from_utf8(output.stdout)?;
        let result: Value = serde_json::from_str(last.lines().last().context("no result")?)?;
        let video = &result["result"];
        let cues = video["cues"].as_array().context("missing cues")?;
        ensure!(
            cues.iter().any(|c| c["end"].as_f64() > c["start"].as_f64()
                && !c["text"].as_str().unwrap_or_default().trim().is_empty()),
            "no timed speech"
        );
        println!(
            "phone playback {} seconds {} cues {} captions",
            video["duration"],
            cues.len(),
            video["captions"].as_array().unwrap().len()
        );
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires isolated runtime, FFmpeg and generated speech.mp4"]
    async fn playback_mux_recognition() -> Result<()> {
        let dir = PathBuf::from(std::env::var("LOOP_VIDEO_TEST")?);
        let python = dir.join(if cfg!(windows) {
            "runtime/Scripts/python.exe"
        } else {
            "runtime/bin/python"
        });
        let file = Temporary(dir.join("playback-test.part"));
        let files = Input::new(&file.0);
        let exe = which("ffmpeg", &login_path()).context("FFmpeg")?;
        let status = command(&exe)
            .args(["-y", "-i"])
            .arg(dir.join("speech.mp4"))
            .args([
                "-an", "-r", "25", "-c:v", "libx264", "-bf", "0", "-f", "h264",
            ])
            .arg(&files.raw.0)
            .args(["-vn", "-ar", "48000", "-ac", "2", "-f", "s16le"])
            .arg(&files.sound.0)
            .status()
            .await?;
        ensure!(status.success(), "input");
        let status=command(&python).args(["-I","-c","import sys,av;f=av.open(sys.argv[1]);open(sys.argv[2],'w').writelines(str(i*40000)+'\\n' for i,_ in enumerate(f.decode(video=0)))"])
            .arg(&files.raw.0).arg(&files.times.0).status().await?;
        ensure!(status.success(), "timestamps");
        mux(&python, &file.0).await?;
        let output = command(&python)
            .args(["-I", "-X", "utf8", "-c", WORKER])
            .arg(dir.join("runtime/base"))
            .arg(&file.0)
            .stdout(Stdio::piped())
            .output()
            .await?;
        ensure!(output.status.success(), "recognition");
        let last = String::from_utf8(output.stdout)?;
        let result: Value = serde_json::from_str(last.lines().last().context("no cues")?)?;
        ensure!(
            result["result"]["cues"].to_string().contains("视频")
                && result["result"]["captions"].to_string().contains("LOOP"),
            "invalid content"
        );
        Ok(())
    }
}
