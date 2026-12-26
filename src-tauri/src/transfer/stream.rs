//! Staging is stable across restarts. Publish only a byte-verified file.
use super::*;
use sha2::{Digest, Sha256};

pub(super) async fn local_hash(path: &Path) -> anyhow::Result<String> {
    let mut file = tokio::fs::File::open(path).await?;
    let mut data = vec![0; 512 * 1024];
    let mut h = Sha256::new();
    loop {
        let n = file.read(&mut data).await?;
        if n == 0 {
            break;
        }
        h.update(&data[..n]);
    }
    Ok(format!("{:x}", h.finalize()))
}
pub(super) async fn remote_hash(serial: &str, path: &str) -> anyhow::Result<String> {
    let text = shell(serial, &format!("sha256sum < {}", sh_quote(path))).await?;
    let hash = text.split_whitespace().next().unwrap_or_default();
    anyhow::ensure!(
        hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
        "手机无法校验文件，请检查读取权限和 sha256sum 支持"
    );
    Ok(hash.to_ascii_lowercase())
}
pub(super) async fn bound(store: &Store, t: &Transfer, serial: &str) -> anyhow::Result<()> {
    let link = crate::device_link::link(store, &t.phone_id)?;
    let endpoint: String = store.conn().query_row(
        "SELECT endpoint FROM phone WHERE id=?1 AND removed_at IS NULL",
        [&t.phone_id],
        |r| r.get(0),
    )?;
    anyhow::ensure!(
        endpoint == format!("adb:{serial}")
            && !link.paused
            && matches!(link.state.as_str(), "" | "online"),
        "连接有变化，请核对手机后重试"
    );
    if let Some(key) = link.fingerprint {
        anyhow::ensure!(
            crate::device_link::probe(serial).await.as_ref() == Some(&key),
            "无法确认是原手机，已停止传输"
        );
    }
    Ok(())
}

pub(super) async fn same_tree(serial: &str, local: &Path, remote: &str) -> anyhow::Result<()> {
    let mut stack = vec![(local.to_owned(), remote.to_string())];
    let mut count = 0;
    while let Some((dir, root)) = stack.pop() {
        for e in std::fs::read_dir(dir)? {
            let e = e?;
            let path = e.path();
            let name = e
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("无法识别文件名"))?;
            let p = format!("{root}/{name}");
            let ty = e.file_type()?;
            if ty.is_dir() {
                stack.push((path, p));
            } else {
                anyhow::ensure!(
                    ty.is_file() && local_hash(&path).await? == remote_hash(serial, &p).await?,
                    "文件夹校验失败，请重试"
                );
                count += 1;
            }
        }
    }
    anyhow::ensure!(
        remote_tree(serial, remote).await?.1 == count,
        "文件夹内容有变化，请重试"
    );
    Ok(())
}

pub(super) fn stage(id: &str) -> String {
    format!(".loop-{:x}.part", Sha256::digest(id.as_bytes()))
}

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
    digest: &str,
    cancel: &CancellationToken,
) -> anyhow::Result<bool> {
    let upload = t.direction == "up";
    let suffix = stage(&t.id);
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
    let mut invalid = false;
    let copying = async {
        let mut first_error = None;
        let mut progress = 0;
        for attempt in 0..4 {
            if attempt > 0 {
                if !wait_online(serial, cancel).await {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
                bound(store, t, serial).await?;
            }
            let offset = if upload {
                remote_size(serial, &part).await.unwrap_or_default()
            } else {
                std::fs::metadata(&part)
                    .map(|m| m.len())
                    .unwrap_or_default()
            };
            invalid = offset > size;
            anyhow::ensure!(!invalid, "分段文件大小不符，已清理，请重试");
            if upload && size == 0 {
                shell(serial, &format!(": > {q}")).await?;
            }
            let mut progress_update = |written: u64| {
                progress = progress.max(written);
                if let Some(l) = live().lock().unwrap().get_mut(&t.id) {
                    l.done = progress
                }
                emit(store, &t.id);
            };
            progress_update(offset);
            let result = if upload {
                push(serial, local, &part, offset, size, progress_update).await
            } else {
                pull(serial, remote, &part, offset, size, progress_update).await
            };
            if let Err(e) = result {
                first_error = Some(e);
                continue;
            }
            let actual = if upload {
                anyhow::ensure!(
                    remote_size(serial, &part).await == Some(size),
                    "手机保存失败"
                );
                remote_hash(serial, &part).await?
            } else {
                anyhow::ensure!(std::fs::metadata(&part)?.len() == size, "下载文件有变化");
                local_hash(Path::new(&part)).await?
            };
            invalid = actual != digest;
            anyhow::ensure!(!invalid, "完整性校验失败，已丢弃异常分段，请重试");
            bound(store, t, serial).await?;
            if upload {
                let dest = sh_quote(remote);
                shell(
                    serial,
                    &format!("[ ! -e {dest} ] && mv -n {q} {dest} && [ ! -e {q} ]"),
                )
                .await?;
            } else {
                anyhow::ensure!(!Path::new(local).exists(), "保存位置已被占用，请重试");
                std::fs::rename(&part, local)?;
            }
            tr::verified(store, &t.id, false)?;
            return Ok(true);
        }
        Err(first_error.unwrap_or_else(|| anyhow::anyhow!("设备离线")))
    };
    let result = tokio::select! {r=copying=>r,_=cancel.cancelled()=>Ok(false)};
    let cleanup = !upload || bound(store, t, serial).await.is_ok();
    if upload && cleanup {
        let _ = shell(serial, &format!("rm -f {chunk}")).await;
    }
    if cleanup && (matches!(result, Ok(false)) || invalid) {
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
            .kill_on_drop(true)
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
    f.sync_all().await?;
    drop(input);
    anyhow::ensure!(child.wait().await?.success(), "读取手机文件失败");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn same_size_corruption_and_stable_staging() -> anyhow::Result<()> {
        let dir = std::env::temp_dir().join(format!("loop-check-{:x}", rand::random::<u128>()));
        std::fs::create_dir(&dir)?;
        let p = dir.join(stage("first"));
        std::fs::write(&p, b"abc")?;
        let orig = local_hash(&dir.join(stage("first"))).await?;
        assert_ne!(stage("first"), stage("second"));
        assert_eq!(
            orig,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        std::fs::write(&p, b"abd")?;
        assert_ne!(orig, local_hash(&p).await?);
        std::fs::remove_file(p)?;
        std::fs::remove_dir(dir)?;
        Ok(())
    }
}
