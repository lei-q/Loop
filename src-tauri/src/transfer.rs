//! 互传文件 (computer ↔ phone) with progress and cancel. Files or whole folders.
//!
//! Each file is one `loop_core::transfer` row (the 互传记录). A batch copies its files one after
//! another with `adb push` / `adb pull`; progress comes from watching the destination grow (adb
//! prints none when its output is piped), every 600 ms, as `loop://transfer` events. Cancelling
//! kills the adb process and removes the half-copied file.

mod stream;
use loop_core::Store;
use loop_core::transfer::{self as tr, NewFile, Transfer};
use loop_device::device::sh_quote;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;

static APP: OnceLock<AppHandle> = OnceLock::new();

struct Live {
    done: u64,
    cancel: CancellationToken,
}

fn live() -> &'static Mutex<HashMap<String, Live>> {
    static L: OnceLock<Mutex<HashMap<String, Live>>> = OnceLock::new();
    L.get_or_init(Default::default)
}

/// Phone folder for files sent from the computer.
pub const PHONE_DIR: &str = "/sdcard/Download/Loop";

pub fn init(app: AppHandle, store: &Store) {
    let _ = APP.set(app);
    if let Ok(n) = tr::interrupt_stale(store)
        && n > 0
    {
        log::info!("transfer: {n} unfinished from the last run marked failed");
    }
}

/// With the live byte count of a running one.
fn with_live(mut t: Transfer) -> Transfer {
    if t.status == "running"
        && let Some(l) = live().lock().unwrap().get(&t.id)
    {
        t.done = l.done.min(t.size.max(l.done));
    }
    t
}

fn emit(store: &Store, id: &str) {
    if let (Some(app), Ok(t)) = (APP.get(), tr::get(store, id)) {
        let _ = app.emit("loop://transfer", &with_live(t));
    }
}

pub fn list(store: &Store, phone_id: Option<&str>, limit: usize) -> anyhow::Result<Vec<Transfer>> {
    Ok(tr::list(store, phone_id, limit)?
        .into_iter()
        .map(with_live)
        .collect())
}

/// Cancel a queued or running file (a whole batch when `id` is a batch id).
pub fn cancel(store: &Store, id: &str) -> anyhow::Result<()> {
    let ids: Vec<String> = tr::unfinished(store)?
        .into_iter()
        .filter(|t| (t.id == id || t.batch == id) && !t.finished())
        .map(|t| t.id)
        .collect();
    for i in ids {
        let running = live()
            .lock()
            .unwrap()
            .get(&i)
            .map(|l| l.cancel.cancel())
            .is_some();
        if !running {
            tr::finish(store, &i, "cancelled", "")?;
            emit(store, &i);
        }
    }
    Ok(())
}

/// A name usable on the phone (shell commands quote it; only path breakers are replaced).
fn phone_name(name: &str, n: usize) -> String {
    let ok = !name.is_empty()
        && !name.contains(['/', '\\', '\n', '\r', '\0'])
        && name != "."
        && name != "..";
    if ok {
        return name.to_string();
    }
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| e.chars().all(|c| c.is_ascii_alphanumeric()))
        .map(|e| format!(".{e}"))
        .unwrap_or_default();
    format!("file-{n}{ext}")
}

fn with_suffix(name: &str, n: usize) -> String {
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => format!("{stem} ({n}).{ext}"),
        _ => format!("{name} ({n})"),
    }
}

async fn shell(serial: &str, cmd: &str) -> anyhow::Result<String> {
    loop_device::adb::run_serial(serial, &["shell", cmd]).await
}

/// Deploy the read-only media helper once per device. Retry after device resets.
pub async fn preview(serial: &str, path: &str, large: bool) -> anyhow::Result<(String, u64)> {
    use loop_device::{adb, device};
    use std::sync::LazyLock;
    use tokio::sync::{Mutex as AsyncMutex, Semaphore};
    static JARS: LazyLock<AsyncMutex<HashMap<String, String>>> = LazyLock::new(Default::default);
    static SLOTS: Semaphore = Semaphore::const_new(3);
    const JAR: &[u8] = include_bytes!("../../crates/loop-device/assets/loop-album.jar");
    device::check_phone_path(path)?;
    let kind = device::kind_of(path);
    anyhow::ensure!(kind != "doc", "只支持照片和视频");
    let _permit = SLOTS.acquire().await?;
    let jar = {
        let mut paths = JARS.lock().await;
        if let Some(p) = paths.get(serial) {
            p.clone()
        } else {
            use sha2::{Digest, Sha256};
            let name = format!("loop-album-{:x}.jar", Sha256::digest(JAR));
            let local = std::env::temp_dir()
                .join(format!("loop-album-{:032x}.jar", rand::random::<u128>()));
            std::fs::write(&local, JAR)?;
            let p = format!("/data/local/tmp/{name}");
            let _ = shell(serial, &format!("rm -f {}", sh_quote(&p))).await;
            let pushed = adb::run_serial(serial, &["push", &local.to_string_lossy(), &p]).await;
            let _ = std::fs::remove_file(local);
            pushed?;
            shell(serial, &format!("chmod 444 {p}")).await?;
            paths.insert(serial.to_string(), p.clone());
            p
        }
    };
    let scale = if large { "large" } else { "small" };
    let cmd = format!(
        "CLASSPATH={jar} app_process / Album {} {scale} {kind}",
        sh_quote(path)
    );
    let out = tokio::time::timeout(Duration::from_secs(15), shell(serial, &cmd)).await??;
    if out.contains("ClassNotFoundException") || out.contains("Could not find class") {
        JARS.lock().await.remove(serial);
    }
    let (duration, data) = out
        .lines()
        .find_map(|l| l.strip_prefix("LOOP:").and_then(|l| l.split_once(':')))
        .ok_or_else(|| anyhow::anyhow!("无法生成预览"))?;
    anyhow::ensure!(
        data.starts_with("/9j/") && data.len() < 5_000_000,
        "无效的预览"
    );
    Ok((format!("data:image/jpeg;base64,{data}"), duration.parse()?))
}

async fn remote_size(serial: &str, path: &str) -> Option<u64> {
    shell(
        serial,
        &format!("stat -c %s {} 2>/dev/null", sh_quote(path)),
    )
    .await
    .ok()?
    .trim()
    .parse()
    .ok()
}

async fn remote_exists(serial: &str, path: &str) -> anyhow::Result<bool> {
    Ok(shell(
        serial,
        &format!("[ -e {} ] && echo yes || echo no", sh_quote(path)),
    )
    .await?
    .trim()
        == "yes")
}

async fn remote_is_dir(serial: &str, path: &str) -> anyhow::Result<bool> {
    Ok(shell(
        serial,
        &format!("[ -d {} ] && echo yes || echo no", sh_quote(path)),
    )
    .await?
    .trim()
        == "yes")
}

/// Bytes and files under a phone folder.
async fn remote_tree(serial: &str, path: &str) -> anyhow::Result<(u64, u32)> {
    let out = shell(
        serial,
        &format!(
            "find {}/ -type f -exec stat -c %s {{}} + 2>/dev/null",
            sh_quote(path)
        ),
    )
    .await?;
    let sizes: Vec<u64> = out.lines().filter_map(|l| l.trim().parse().ok()).collect();
    Ok((sizes.iter().sum(), sizes.len() as u32))
}

/// Bytes and files under a computer folder (a file: its size, 1).
fn local_tree(path: &Path) -> (u64, u32) {
    let Ok(m) = std::fs::symlink_metadata(path) else {
        return (0, 0);
    };
    if m.is_file() {
        return (m.len(), 1);
    }
    if !m.is_dir() {
        return (0, 0);
    }
    let mut total = (0, 0);
    if let Ok(rd) = std::fs::read_dir(path) {
        for e in rd.flatten() {
            let (b, n) = local_tree(&e.path());
            total.0 += b;
            total.1 += n;
        }
    }
    total
}

/// Queue files from the computer to the phone and start copying. Returns the queued rows.
pub fn send(
    store: Arc<Store>,
    phone_id: &str,
    phone_name_: &str,
    serial: &str,
    files: &[String],
) -> anyhow::Result<Vec<Transfer>> {
    anyhow::ensure!(!files.is_empty(), "没有选文件");
    let mut items = vec![];
    for (i, f) in files.iter().enumerate() {
        let p = PathBuf::from(f);
        let meta = std::fs::metadata(&p).map_err(|e| anyhow::anyhow!("读不到 {f}：{e}"))?;
        let folder = meta.is_dir();
        let name = p
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "file".into());
        let pn = phone_name(&name, i + 1);
        let size = if folder { local_tree(&p).0 } else { meta.len() };
        items.push(NewFile {
            remote: if !folder && loop_device::device::kind_of(&pn) != "doc" {
                format!("/sdcard/Pictures/Loop/{pn}")
            } else {
                format!("{PHONE_DIR}/{pn}")
            },
            name: pn,
            local: f.clone(),
            size,
            folder,
        });
    }
    let rows = tr::queue(&store, phone_id, phone_name_, "up", &items)?;
    run(store, serial.to_string(), rows.clone());
    Ok(rows)
}

/// Queue files or folders from the phone (paths under /sdcard; `true` = folder) into
/// `dest_dir` and start copying.
pub fn pull(
    store: Arc<Store>,
    phone_id: &str,
    phone_name_: &str,
    serial: &str,
    paths: &[(String, u64, bool)],
    dest_dir: &Path,
) -> anyhow::Result<Vec<Transfer>> {
    anyhow::ensure!(!paths.is_empty(), "没有选文件");
    let mut items = vec![];
    for (p, size, folder) in paths {
        let p = p.trim_end_matches('/');
        loop_device::device::check_phone_path(p)?;
        anyhow::ensure!(p != "/sdcard", "不能复制整个存储，选里面的文件夹");
        let name = p.rsplit('/').next().unwrap_or("file").to_string();
        anyhow::ensure!(
            !name.is_empty() && name != "." && !name.contains([':', '\\']),
            "文件名不能用于本机"
        );
        items.push(NewFile {
            local: dest_dir.join(&name).to_string_lossy().into_owned(),
            name,
            remote: p.to_string(),
            size: *size,
            folder: *folder,
        });
    }
    let rows = tr::queue(&store, phone_id, phone_name_, "down", &items)?;
    run(store, serial.to_string(), rows.clone());
    Ok(rows)
}

pub fn retry(store: Arc<Store>, serial: &str, id: &str) -> anyhow::Result<Transfer> {
    let t = tr::retry(&store, id)?;
    run(store, serial.into(), vec![t.clone()]);
    Ok(t)
}

fn run(store: Arc<Store>, serial: String, rows: Vec<Transfer>) {
    // Register first, so a cancel right after queueing finds them.
    for t in &rows {
        emit(&store, &t.id);
    }
    tauri::async_runtime::spawn(async move {
        // Serialize writers sharing the same destination to prevent name collisions across batches.
        static LOCKS: std::sync::LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
            std::sync::LazyLock::new(Default::default);
        for t in rows {
            let key = if t.direction == "up" {
                serial.clone()
            } else {
                "desktop".to_owned()
            };
            let queue = LOCKS.lock().unwrap().entry(key).or_default().clone();
            let _guard = queue.lock().await;
            // Cancelled while waiting its turn.
            if tr::get(&store, &t.id).map(|x| x.finished()).unwrap_or(true) {
                continue;
            }
            let res = copy_one(&store, &serial, &t).await;
            let (status, err) = match res {
                Ok(true) => ("done", String::new()),
                Ok(false) => ("cancelled", String::new()),
                Err(e) => ("failed", friendly(&format!("{e:#}"))),
            };
            live().lock().unwrap().remove(&t.id);
            let _ = tr::finish(&store, &t.id, status, &err);
            emit(&store, &t.id);
        }
    });
}

fn friendly(e: &str) -> String {
    let l = e.to_lowercase();
    if l.contains("no space") {
        "空间不够了".into()
    } else if l.contains("permission denied") || l.contains("read-only") {
        "没有权限写入（手机上的这个位置不能写）".into()
    } else if l.contains("device offline")
        || l.contains("not found") && l.contains("device")
        || l.contains("no devices")
    {
        "手机断开了：检查 USB 线或网络后再试".into()
    } else {
        e.lines().last().unwrap_or(e).trim().to_string()
    }
}

/// Copy one file. Ok(false) = cancelled.
async fn copy_one(store: &Store, serial: &str, t: &Transfer) -> anyhow::Result<bool> {
    let cancel = CancellationToken::new();
    live().lock().unwrap().insert(
        t.id.clone(),
        Live {
            done: 0,
            cancel: cancel.clone(),
        },
    );

    if tr::get(store, &t.id)?.finished() {
        return Ok(false);
    }
    if !stream::wait_online(serial, &cancel).await {
        if cancel.is_cancelled() {
            return Ok(false);
        }
        anyhow::bail!("手机离线，请重新连接后重试");
    }
    stream::bound(store, t, serial).await?;
    let mut reused = false;
    let mut digest = String::new();
    let upload = t.direction == "up";
    let is_dir = if upload {
        Path::new(&t.local_path).is_dir()
    } else {
        remote_is_dir(serial, &t.remote_path).await?
    };
    anyhow::ensure!(is_dir == t.folder, "源文件类型有变化，请重新选择");
    tr::start(store, &t.id)?;
    emit(store, &t.id);
    if !is_dir {
        digest = tokio::select! {
            _=cancel.cancelled()=>return Ok(false),
            r=async {if upload {stream::local_hash(Path::new(&t.local_path)).await} else {stream::remote_hash(serial,&t.remote_path).await}}=>r?,
        };
        tr::pin(store, &t.id, &digest)?;
    }
    // Where it really goes: never overwrite something already there. A folder keeps its
    // name (a suffix when taken); its size is everything inside.
    let suffixed = |name: &str, n: usize, folder: bool| {
        if folder {
            format!("{name} ({n})")
        } else {
            with_suffix(name, n)
        }
    };
    let (local, remote, size, files, folder) = if t.direction == "up" {
        let dir = t.remote_path.rsplit_once('/').unwrap().0;
        shell(serial, &format!("mkdir -p {}", sh_quote(dir))).await?;
        let folder = is_dir;
        let mut remote = t.remote_path.clone();
        let mut n = 1;
        while remote_exists(serial, &remote).await? {
            if !folder
                && !remote_is_dir(serial, &remote).await?
                && remote_size(serial, &remote).await
                    == Some(std::fs::metadata(&t.local_path)?.len())
                && stream::remote_hash(serial, &remote).await? == digest
            {
                reused = true;
                break;
            }
            remote = format!("{dir}/{}", suffixed(&t.name, n, folder));
            n += 1;
        }
        let (size, files) = local_tree(Path::new(&t.local_path));
        anyhow::ensure!(folder || files == 1, "电脑上找不到这个文件了");
        (t.local_path.clone(), remote, size, files, folder)
    } else {
        let folder = is_dir;
        let (size, files) = if folder {
            remote_tree(serial, &t.remote_path).await?
        } else {
            match remote_size(serial, &t.remote_path).await {
                Some(s) => (s, 1),
                None => anyhow::bail!("手机上找不到这个文件了"),
            }
        };
        let dest = Path::new(&t.local_path);
        if let Some(d) = dest.parent() {
            std::fs::create_dir_all(d)?;
        }
        let mut local = dest.to_path_buf();
        let mut n = 1;
        while local.exists() {
            if !folder
                && local.is_file()
                && !local.is_symlink()
                && local.metadata()?.len() == size
                && stream::local_hash(&local).await? == digest
            {
                reused = true;
                break;
            }
            local = dest.with_file_name(suffixed(&t.name, n, folder));
            n += 1;
        }
        (
            local.to_string_lossy().into_owned(),
            t.remote_path.clone(),
            size,
            files,
            folder,
        )
    };
    let name = if t.direction == "up" {
        remote.rsplit('/').next().unwrap_or(&t.name).to_string()
    } else {
        Path::new(&local)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or(t.name.clone())
    };
    tr::set_paths(
        store,
        &t.id,
        &name,
        &local,
        &remote,
        size,
        if folder { files } else { 0 },
    )?;
    if cancel.is_cancelled() {
        return Ok(false);
    }
    if reused {
        tr::verified(store, &t.id, true)?;
        return Ok(true);
    }

    // Windows adb's recursive pull can split UTF-8 directory names. Build the tree using
    // native paths and give adb one file at a time. Never join unvalidated remote components.
    if cfg!(windows) && folder && t.direction == "down" {
        let result = pull_tree(serial, &t.id, &remote, Path::new(&local), &cancel, store).await;
        if !matches!(result, Ok(true)) {
            remove_partial(serial, t, &local, &remote, true).await;
        }
        if matches!(result, Ok(true)) {
            stream::same_tree(serial, Path::new(&local), &remote).await?;
            tr::verified(store, &t.id, false)?;
        }
        return result;
    }
    if !folder {
        if !stream::transfer(store, t, serial, &local, &remote, size, &digest, &cancel).await? {
            return Ok(false);
        }
    } else {
        let args: Vec<&str> = if t.direction == "up" {
            vec!["-s", serial, "push", &local, &remote]
        } else {
            vec!["-s", serial, "pull", &remote, &local]
        };
        let mut child = loop_device::adb::adb_cmd()
            .args(&args)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()?;
        let mut stderr = child.stderr.take();
        let err_task = tokio::spawn(async move {
            let mut s = String::new();
            if let Some(e) = stderr.as_mut() {
                let _ = e.read_to_string(&mut s).await;
            }
            s
        });

        let mut tick = tokio::time::interval(Duration::from_millis(600));
        let status = loop {
            tokio::select! {
                r = child.wait() => break Some(r?),
                _ = cancel.cancelled() => {
                    let _ = child.kill().await;
                    break None;
                }
                _ = tick.tick() => {
                    let done = match (t.direction == "up", folder) {
                        (true, false) => remote_size(serial, &remote).await.unwrap_or(0),
                        (true, true) => remote_tree(serial, &remote).await.map(|x| x.0).unwrap_or(0),
                        (false, _) => local_tree(Path::new(&local)).0,
                    };
                    if let Some(l) = live().lock().unwrap().get_mut(&t.id) {
                        l.done = done;
                    }
                    emit(store, &t.id);
                }
            }
        };
        let Some(status) = status else {
            // Cancelled: no half files left behind.
            remove_partial(serial, t, &local, &remote, folder).await;
            return Ok(false);
        };
        let err = err_task.await.unwrap_or_default();
        if !status.success() {
            if t.direction == "down" {
                remove_partial(serial, t, &local, &remote, folder).await;
            }
            anyhow::bail!(
                "{}",
                if err.trim().is_empty() {
                    format!("adb 退出码 {status}")
                } else {
                    err.trim().to_string()
                }
            );
        }
    }
    if folder {
        stream::same_tree(serial, Path::new(&local), &remote).await?;
        tr::verified(store, &t.id, false)?;
    }
    if t.direction == "up" {
        // Index it so the gallery and file pickers see it right away (a folder: its pictures
        // and videos).
        let scan = |p: &str| {
            format!(
                "am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d {} >/dev/null",
                sh_quote(&format!("file://{p}"))
            )
        };
        if folder {
            let list = shell(
                serial,
                &format!(
                    "find {}/ -type f 2>/dev/null | head -200",
                    sh_quote(&remote)
                ),
            )
            .await
            .unwrap_or_default();
            let media: Vec<String> = list
                .lines()
                .map(str::trim)
                .filter(|p| matches!(loop_device::device::kind_of(p), "image" | "video"))
                .map(scan)
                .collect();
            for chunk in media.chunks(20) {
                let _ = shell(serial, &chunk.join("; ")).await;
            }
        } else {
            let _ = shell(serial, &scan(&remote)).await;
        }
    }
    Ok(true)
}

async fn pull_tree(
    serial: &str,
    id: &str,
    remote: &str,
    dest: &Path,
    cancel: &CancellationToken,
    store: &Store,
) -> anyhow::Result<bool> {
    let prefix = format!("{remote}/");
    let q = sh_quote(remote);
    let cmd = format!(
        "cd {q} && find . -mindepth 1 \\( -type d -o -type f \\) -exec stat -c '%F|%n' {{}} +"
    );
    let listing = shell(serial, &cmd).await?;
    std::fs::create_dir(dest)?;
    let mut done = 0;
    for line in listing.lines() {
        let (kind, rel) = line
            .split_once("|./")
            .ok_or_else(|| anyhow::anyhow!("无法读取手机路径"))?;
        anyhow::ensure!(
            !rel.contains([':', '\\'])
                && rel
                    .split('/')
                    .all(|c| !c.is_empty() && !c.ends_with(['.', ' '])),
            "无法保存此文件名"
        );
        let to = dest.join(rel);
        if kind == "directory" {
            std::fs::create_dir_all(&to)?;
            continue;
        }
        anyhow::ensure!(
            kind.starts_with("regular") && !to.exists(),
            "无法保存同名文件"
        );
        std::fs::create_dir_all(to.parent().unwrap())?;
        let mut cmd = loop_device::adb::adb_cmd();
        cmd.kill_on_drop(true)
            .args(["-s", serial, "pull", &format!("{prefix}{rel}")])
            .arg(&to);
        let out = tokio::select! {
            _=cancel.cancelled()=>return Ok(false),
            r=cmd.output()=>r?,
        };
        anyhow::ensure!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        done += std::fs::metadata(&to)?.len();
        if let Some(l) = live().lock().unwrap().get_mut(id) {
            l.done = done;
        }
        emit(store, id);
    }
    Ok(true)
}
async fn remove_partial(serial: &str, t: &Transfer, local: &str, remote: &str, folder: bool) {
    if t.direction == "up" {
        let _ = shell(serial, &format!("rm -rf {}", sh_quote(remote))).await;
    } else if folder {
        let _ = std::fs::remove_dir_all(local);
    } else {
        let _ = std::fs::remove_file(local);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Needs a phone: LOOP_TEST_SERIAL=<serial> cargo test -p echo-hand transfer_real -- --ignored --nocapture
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn transfer_real_phone() {
        let serial = std::env::var("LOOP_TEST_SERIAL").expect("LOOP_TEST_SERIAL");
        let store = Arc::new(Store::memory().unwrap());
        store
            .conn()
            .execute(
                "INSERT INTO phone(id,name,region,endpoint) VALUES('P','测试机','cn',?1)",
                [format!("adb:{serial}")],
            )
            .unwrap();
        let dir = std::env::temp_dir().join(format!("loop-xfer-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let wait = |id: String| {
            let store = store.clone();
            async move {
                for _ in 0..600 {
                    let t = tr::get(&store, &id).unwrap();
                    if t.finished() {
                        return t;
                    }
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
                panic!("transfer {id} did not finish");
            }
        };
        // 1. computer → phone → computer, byte for byte the same size
        let small = dir.join("loop 测试.bin");
        std::fs::write(
            &small,
            (0..3_000_000u32)
                .map(|i| (i.wrapping_mul(2654435761) >> 13) as u8)
                .collect::<Vec<_>>(),
        )
        .unwrap();
        let up = send(
            store.clone(),
            "P",
            "测试机",
            &serial,
            &[small.to_string_lossy().into_owned()],
        )
        .unwrap();
        let t = wait(up[0].id.clone()).await;
        println!("up: {} {} → {}", t.status, t.error, t.remote_path);
        assert_eq!(t.status, "done");
        assert_eq!(remote_size(&serial, &t.remote_path).await, Some(3_000_000));
        let back = pull(
            store.clone(),
            "P",
            "测试机",
            &serial,
            &[(t.remote_path.clone(), 3_000_000, false)],
            &dir.join("back"),
        )
        .unwrap();
        let b = wait(back[0].id.clone()).await;
        println!("down: {} → {}", b.status, b.local_path);
        assert_eq!(
            std::fs::read(&b.local_path).unwrap(),
            std::fs::read(&small).unwrap()
        );
        assert_eq!(b.integrity, "verified");
        let dup = pull(
            store.clone(),
            "P",
            "测试机",
            &serial,
            &[(t.remote_path.clone(), 0, false)],
            &dir.join("back"),
        )
        .unwrap();
        let reused = wait(dup[0].id.clone()).await;
        assert_eq!(reused.integrity, "reused");
        assert_eq!(reused.local_path, b.local_path);
        // Recreate the persisted state at process exit. A partial must retain its identity,
        // be checked against the source, and never become visible if a byte changes.
        for corrupt in [true, false] {
            let target = dir.join(if corrupt {
                "damaged.bin"
            } else {
                "resumed.bin"
            });
            let row = tr::queue(
                &store,
                "P",
                "测试机",
                "down",
                &[NewFile {
                    local: target.to_string_lossy().into_owned(),
                    remote: t.remote_path.clone(),
                    name: "test.bin".into(),
                    size: t.size,
                    folder: false,
                }],
            )
            .unwrap()
            .remove(0);
            tr::start(&store, &row.id).unwrap();
            let mut prefix = std::fs::read(&small).unwrap();
            prefix.truncate(1_000_000);
            if corrupt {
                prefix[9] ^= 1;
            }
            let hidden = dir.join(stream::stage(&row.id));
            std::fs::write(&hidden, prefix).unwrap();
            tr::interrupt_stale(&store).unwrap();
            retry(store.clone(), &serial, &row.id).unwrap();
            let result = wait(row.id).await;
            if corrupt {
                assert_eq!(result.status, "failed");
                assert!(result.error.contains("校验失败"));
                assert!(!target.exists());
            } else {
                assert_eq!(result.integrity, "verified");
                assert_eq!(
                    std::fs::read(target).unwrap(),
                    std::fs::read(&small).unwrap()
                );
            }
            assert!(!hidden.exists());
        }
        // 2. a big one, cancelled half way: nothing left on the phone
        let big = dir.join(format!("loop-test-{:032x}.bin", rand::random::<u128>()));
        // Random bytes: adb compresses, so anything regular would be copied before the first poll.
        let mut rnd = vec![0u8; 60_000_000];
        rand::fill(&mut rnd[..]);
        std::fs::write(&big, rnd).unwrap();
        let up2 = send(
            store.clone(),
            "P",
            "测试机",
            &serial,
            &[big.to_string_lossy().into_owned()],
        )
        .unwrap();
        let mut seen = 0;
        for _ in 0..100 {
            tokio::time::sleep(Duration::from_millis(300)).await;
            seen = live()
                .lock()
                .unwrap()
                .get(&up2[0].id)
                .map(|l| l.done)
                .unwrap_or(0);
            let row = tr::get(&store, &up2[0].id).unwrap();
            assert!(
                !row.finished(),
                "Ended before cancel: {} {}",
                row.status,
                row.error
            );
            if seen > 0 {
                break;
            }
        }
        println!("progress seen before cancel: {seen} bytes");
        assert!(seen > 0, "progress should be reported");
        cancel(&store, &up2[0].id).unwrap();
        let c = wait(up2[0].id.clone()).await;
        assert_eq!(c.status, "cancelled");
        let left = remote_size(&serial, &c.remote_path).await;
        println!("cancelled file was {}", c.remote_path);
        println!("after cancel on phone: {left:?}");
        assert!(left.is_none(), "half file removed");
        let _ = shell(&serial, &format!("rm -f '{}'", t.remote_path)).await;
        // Verify streaming rather than the small-file adb sync path.
        let streamed = send(
            store.clone(),
            "P",
            "测试机",
            &serial,
            &[big.to_string_lossy().into_owned()],
        )
        .unwrap();
        let uploaded = wait(streamed[0].id.clone()).await;
        assert_eq!(uploaded.status, "done", "{}", uploaded.error);
        let pulled = pull(
            store.clone(),
            "P",
            "测试机",
            &serial,
            &[(uploaded.remote_path.clone(), 0, false)],
            &dir.join("back"),
        )
        .unwrap();
        let downloaded = wait(pulled[0].id.clone()).await;
        let _ = shell(
            &serial,
            &format!("rm -f {}", sh_quote(&uploaded.remote_path)),
        )
        .await;
        assert_eq!(downloaded.status, "done", "{}", downloaded.error);
        assert!(std::fs::read(&downloaded.local_path).unwrap() == std::fs::read(&big).unwrap());
        // 3. a folder (with a sub-folder and an awkward name) there and back
        let fold = dir.join("相册 o'k");
        std::fs::create_dir_all(fold.join("子目录")).unwrap();
        std::fs::write(fold.join("a.txt"), vec![1u8; 1000]).unwrap();
        std::fs::write(fold.join("子目录/b.bin"), vec![2u8; 2000]).unwrap();
        let up3 = send(
            store.clone(),
            "P",
            "测试机",
            &serial,
            &[fold.to_string_lossy().into_owned()],
        )
        .unwrap();
        assert!(up3[0].folder);
        let f = wait(up3[0].id.clone()).await;
        println!(
            "folder up: {} {} → {} ({} files, {} bytes)",
            f.status, f.error, f.remote_path, f.files, f.size
        );
        assert!(f.remote_path.ends_with("相册 o'k"), "keeps its name");
        assert_eq!((f.status.as_str(), f.files, f.size), ("done", 2, 3000));
        assert_eq!(
            remote_tree(&serial, &f.remote_path).await.unwrap(),
            (3000, 2)
        );
        let back3 = pull(
            store.clone(),
            "P",
            "测试机",
            &serial,
            &[(f.remote_path.clone(), 0, true)],
            &dir.join("back"),
        )
        .unwrap();
        let b3 = wait(back3[0].id.clone()).await;
        println!(
            "folder down: {} {} → {}",
            b3.status, b3.error, b3.local_path
        );
        assert_eq!(b3.status, "done");
        assert_eq!(local_tree(Path::new(&b3.local_path)), (3000, 2));
        assert!(Path::new(&b3.local_path).join("子目录/b.bin").is_file());
        let _ = shell(&serial, &format!("rm -rf {}", sh_quote(&f.remote_path))).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn names_on_the_phone() {
        assert_eq!(phone_name("报价单.pdf", 1), "报价单.pdf");
        assert_eq!(phone_name("a'b $x.png", 2), "a'b $x.png");
        assert_eq!(phone_name("a\\b.png", 2), "file-2.png");
        assert_eq!(phone_name("..", 3), "file-3");
        assert_eq!(with_suffix("a.png", 1), "a (1).png");
        assert_eq!(with_suffix("README", 2), "README (2)");
        assert_eq!(with_suffix(".env", 1), ".env (1)");
    }

    #[test]
    fn errors_people_can_read() {
        assert_eq!(
            friendly("adb: error: failed to copy: No space left on device"),
            "空间不够了"
        );
        assert_eq!(
            friendly("error: device offline"),
            "手机断开了：检查 USB 线或网络后再试"
        );
    }
}
