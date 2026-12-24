//! Large media uses a binary, non-PTY adb shell stream. The destination stays hidden
//! until the size matches. A reconnect resumes the same file on the same serial.
use super::*;
use tokio::io::{AsyncSeekExt, AsyncWriteExt};

pub(super) async fn wait_online(serial: &str, stop: &CancellationToken) -> bool {
    let mut cmd = loop_device::adb::adb_cmd();
    cmd.args(["-s", serial, "wait-for-device"])
        .kill_on_drop(true);
    tokio::select! {
        _=stop.cancelled()=>false,
        r=tokio::time::timeout(Duration::from_secs(180),cmd.output())=>matches!(r,Ok(Ok(out)) if out.status.success())
    }
}

pub(super) async fn transfer(
    store: &Store,
    t: &Transfer,
    serial: &str,
    local: &str,
    remote: &str,
    size: u64,
    cancel: &CancellationToken,
) -> anyhow::Result<bool> {
    let upload = t.direction == "up";
    let suffix = format!(".loop-{:032x}.part", rand::random::<u128>());
    let part = if upload {
        format!("{}/{}", remote.rsplit_once('/').unwrap().0, suffix)
    } else {
        Path::new(local)
            .with_file_name(suffix)
            .to_string_lossy()
            .into_owned()
    };
    let q = sh_quote(&part);
    let chunk = sh_quote(&format!("{part}.chunk"));
    let copying = async {
        let mut first_error = None;
        let mut progress = 0;
        for attempt in 0..4 {
            if attempt > 0 {
                if !wait_online(serial, cancel).await {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            let offset = if upload {
                remote_size(serial, &part).await.unwrap_or_default()
            } else {
                std::fs::metadata(&part)
                    .map(|m| m.len())
                    .unwrap_or_default()
            };
            anyhow::ensure!(offset <= size, "分段文件大小不符");
            let progress_update = |written: u64| {
                progress = progress.max(written);
                if let Some(l) = live().lock().unwrap().get_mut(&t.id) {
                    l.done = progress
                }
                emit(store, &t.id);
            };
            let result = if upload {
                push(serial, local, &part, offset, size, progress_update).await
            } else {
                pull(serial, remote, &part, offset, size, progress_update).await
            };
            if let Err(e) = result {
                first_error = Some(e);
                continue;
            }
            if upload {
                anyhow::ensure!(
                    remote_size(serial, &part).await == Some(size),
                    "手机保存失败"
                );
                let dest = sh_quote(remote);
                shell(serial, &format!("[ ! -e {dest} ] && mv {q} {dest}")).await?;
            } else {
                anyhow::ensure!(
                    std::fs::metadata(&part)?.len() == size && !Path::new(local).exists(),
                    "下载文件有变化"
                );
                std::fs::rename(&part, local)?;
            }
            return Ok(true);
        }
        Err(first_error.unwrap_or_else(|| anyhow::anyhow!("设备离线")))
    };
    let result = tokio::select! {r=copying=>r,_=cancel.cancelled()=>Ok(false)};
    if upload {
        let _ = shell(serial, &format!("rm -f {chunk}")).await;
    }
    if !matches!(result, Ok(true)) {
        if upload {
            let _ = shell(serial, &format!("rm -f {q}")).await;
        } else {
            let _ = std::fs::remove_file(part);
        }
    }
    result
}

// On Windows the adb shell command translates CR/LF and Ctrl-Z on standard input.
// Use the binary sync protocol for each chunk, then append it on the phone.
async fn push(
    serial: &str,
    local: &str,
    part: &str,
    offset: u64,
    size: u64,
    mut update: impl FnMut(u64),
) -> anyhow::Result<()> {
    struct Scratch(std::path::PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }
    let scratch =
        Scratch(std::env::temp_dir().join(format!("loop-{:032x}.chunk", rand::random::<u128>())));
    let remote = format!("{part}.chunk");
    let mut f = tokio::fs::File::open(local).await?;
    f.seek(std::io::SeekFrom::Start(offset)).await?;
    let mut buf = vec![0; 8 * 1024 * 1024];
    let mut pos = offset;
    while pos < size {
        let n = buf.len().min((size - pos) as usize);
        f.read_exact(&mut buf[..n]).await?;
        tokio::fs::write(&scratch.0, &buf[..n]).await?;
        let out = loop_device::adb::adb_cmd()
            .args(["-s", serial, "push"])
            .arg(&scratch.0)
            .arg(&remote)
            .output()
            .await?;
        anyhow::ensure!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        shell(
            serial,
            &format!("cat {} >> {}", sh_quote(&remote), sh_quote(part)),
        )
        .await?;
        pos += n as u64;
        update(pos);
    }
    Ok(())
}
async fn pull(
    serial: &str,
    remote: &str,
    part: &str,
    offset: u64,
    size: u64,
    mut update: impl FnMut(u64),
) -> anyhow::Result<()> {
    let cmd = format!("tail -c +{} {} 2>/dev/null", offset + 1, sh_quote(remote));
    let mut child = loop_device::adb::adb_cmd()
        .args(["-s", serial, "exec-out", &cmd])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut input = child.stdout.take().unwrap();
    let mut f = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(part)
        .await?;
    let mut written = offset;
    let mut buf = vec![0; 256 * 1024];
    let mut tick = std::time::Instant::now();
    while written < size {
        let n = input.read(&mut buf).await?;
        anyhow::ensure!(
            n > 0 && written + n as u64 <= size,
            "文件传输中断或源文件有变化"
        );
        f.write_all(&buf[..n]).await?;
        written += n as u64;
        if tick.elapsed() >= Duration::from_millis(220) || written == size {
            update(written);
            tick = std::time::Instant::now();
        }
    }
    f.flush().await?;
    drop(input);
    anyhow::ensure!(child.wait().await?.success(), "读取手机文件失败");
    Ok(())
}
