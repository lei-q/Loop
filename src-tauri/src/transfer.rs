//! 互传文件 (computer ↔ phone) with progress and cancel.
//!
//! Each file is one `loop_core::transfer` row (the 互传记录). A batch copies its files one after
//! another with `adb push` / `adb pull`; progress comes from watching the destination grow (adb
//! prints none when its output is piped), every 600 ms, as `loop://transfer` events. Cancelling
//! kills the adb process and removes the half-copied file.

use loop_core::Store;
use loop_core::transfer::{self as tr, NewFile, Transfer};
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
    if let Ok(n) = tr::interrupt_stale(store) {
        if n > 0 {
            log::info!("transfer: {n} unfinished from the last run marked failed");
        }
    }
}

/// With the live byte count of a running one.
fn with_live(mut t: Transfer) -> Transfer {
    if t.status == "running" {
        if let Some(l) = live().lock().unwrap().get(&t.id) {
            t.done = l.done.min(t.size.max(l.done));
        }
    }
    t
}

fn emit(store: &Store, id: &str) {
    if let (Some(app), Ok(t)) = (APP.get(), tr::get(store, id)) {
        let _ = app.emit("loop://transfer", &with_live(t));
    }
}

pub fn list(store: &Store, limit: usize) -> anyhow::Result<Vec<Transfer>> {
    Ok(tr::list(store, limit)?.into_iter().map(with_live).collect())
}

/// Cancel a queued or running file (a whole batch when `id` is a batch id).
pub fn cancel(store: &Store, id: &str) -> anyhow::Result<()> {
    let ids: Vec<String> = tr::list(store, 1000)?
        .into_iter()
        .filter(|t| (t.id == id || t.batch == id) && !t.finished())
        .map(|t| t.id)
        .collect();
    for i in ids {
        let running = live().lock().unwrap().get(&i).map(|l| l.cancel.cancel()).is_some();
        if !running {
            tr::finish(store, &i, "cancelled", "")?;
            emit(store, &i);
        }
    }
    Ok(())
}

/// Only plain file names go into a phone path (no quoting games in `adb shell`).
fn phone_name(name: &str, n: usize) -> String {
    let ok = !name.is_empty() && !name.contains(['/', '\'', '"', '`', '$', '\\', '\n']) && name != "." && name != "..";
    if ok {
        return name.to_string();
    }
    let ext = Path::new(name).extension().and_then(|e| e.to_str()).filter(|e| e.chars().all(|c| c.is_ascii_alphanumeric())).map(|e| format!(".{e}")).unwrap_or_default();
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

async fn remote_size(serial: &str, path: &str) -> Option<u64> {
    shell(serial, &format!("stat -c %s '{path}' 2>/dev/null")).await.ok()?.trim().parse().ok()
}

/// Queue files from the computer to the phone and start copying. Returns the queued rows.
pub fn send(store: Arc<Store>, phone_id: &str, phone_name_: &str, serial: &str, files: &[String]) -> anyhow::Result<Vec<Transfer>> {
    anyhow::ensure!(!files.is_empty(), "没有选文件");
    let mut items = vec![];
    for (i, f) in files.iter().enumerate() {
        let p = PathBuf::from(f);
        let meta = std::fs::metadata(&p).map_err(|e| anyhow::anyhow!("读不到 {f}：{e}"))?;
        anyhow::ensure!(meta.is_file(), "「{}」是文件夹，请选文件", p.display());
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into());
        let pn = phone_name(&name, i + 1);
        items.push(NewFile { remote: format!("{PHONE_DIR}/{pn}"), name: pn, local: f.clone(), size: meta.len() });
    }
    let rows = tr::queue(&store, phone_id, phone_name_, "up", &items)?;
    run(store, serial.to_string(), rows.clone());
    Ok(rows)
}

/// Queue files from the phone (paths under /sdcard) into `dest_dir` and start copying.
pub fn pull(store: Arc<Store>, phone_id: &str, phone_name_: &str, serial: &str, paths: &[(String, u64)], dest_dir: &Path) -> anyhow::Result<Vec<Transfer>> {
    anyhow::ensure!(!paths.is_empty(), "没有选文件");
    let mut items = vec![];
    for (p, size) in paths {
        anyhow::ensure!(p.starts_with("/sdcard/") && !p.contains(".."), "只能复制 /sdcard 下的文件");
        let name = p.rsplit('/').next().unwrap_or("file").to_string();
        items.push(NewFile { local: dest_dir.join(&name).to_string_lossy().into_owned(), name, remote: p.clone(), size: *size });
    }
    let rows = tr::queue(&store, phone_id, phone_name_, "down", &items)?;
    run(store, serial.to_string(), rows.clone());
    Ok(rows)
}

fn run(store: Arc<Store>, serial: String, rows: Vec<Transfer>) {
    // Register first, so a cancel right after queueing finds them.
    for t in &rows {
        emit(&store, &t.id);
    }
    tauri::async_runtime::spawn(async move {
        for t in rows {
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
    } else if l.contains("device offline") || l.contains("not found") && l.contains("device") || l.contains("no devices") {
        "手机断开了：检查 USB 线或网络后再试".into()
    } else {
        e.lines().last().unwrap_or(e).trim().to_string()
    }
}

/// Copy one file. Ok(false) = cancelled.
async fn copy_one(store: &Store, serial: &str, t: &Transfer) -> anyhow::Result<bool> {
    let cancel = CancellationToken::new();
    live().lock().unwrap().insert(t.id.clone(), Live { done: 0, cancel: cancel.clone() });

    // Where it really goes: never overwrite something already there.
    let (local, remote, size) = if t.direction == "up" {
        shell(serial, &format!("mkdir -p {PHONE_DIR}")).await?;
        let mut remote = t.remote_path.clone();
        let mut n = 1;
        while remote_size(serial, &remote).await.is_some() {
            remote = format!("{PHONE_DIR}/{}", with_suffix(&t.name, n));
            n += 1;
        }
        (t.local_path.clone(), remote, t.size)
    } else {
        let size = match remote_size(serial, &t.remote_path).await {
            Some(s) => s,
            None => anyhow::bail!("手机上找不到这个文件了"),
        };
        let dest = Path::new(&t.local_path);
        if let Some(d) = dest.parent() {
            std::fs::create_dir_all(d)?;
        }
        let mut local = dest.to_path_buf();
        let mut n = 1;
        while local.exists() {
            local = dest.with_file_name(with_suffix(&t.name, n));
            n += 1;
        }
        (local.to_string_lossy().into_owned(), t.remote_path.clone(), size)
    };
    let name = if t.direction == "up" { remote.rsplit('/').next().unwrap_or(&t.name).to_string() } else { Path::new(&local).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or(t.name.clone()) };
    tr::set_paths(store, &t.id, &name, &local, &remote, size)?;
    tr::start(store, &t.id)?;
    emit(store, &t.id);

    let args: Vec<&str> = if t.direction == "up" { vec!["-s", serial, "push", &local, &remote] } else { vec!["-s", serial, "pull", &remote, &local] };
    let mut child = loop_device::adb::adb_cmd().args(&args).stdout(Stdio::null()).stderr(Stdio::piped()).spawn()?;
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
                let done = if t.direction == "up" { remote_size(serial, &remote).await.unwrap_or(0) } else { std::fs::metadata(&local).map(|m| m.len()).unwrap_or(0) };
                if let Some(l) = live().lock().unwrap().get_mut(&t.id) {
                    l.done = done;
                }
                emit(store, &t.id);
            }
        }
    };
    let Some(status) = status else {
        // Cancelled: no half files left behind.
        if t.direction == "up" {
            let _ = shell(serial, &format!("rm -f '{remote}'")).await;
        } else {
            let _ = std::fs::remove_file(&local);
        }
        return Ok(false);
    };
    let err = err_task.await.unwrap_or_default();
    if !status.success() {
        if t.direction == "down" {
            let _ = std::fs::remove_file(&local);
        }
        anyhow::bail!("{}", if err.trim().is_empty() { format!("adb 退出码 {status}") } else { err.trim().to_string() });
    }
    if t.direction == "up" {
        // Index it so the gallery and file pickers see it right away.
        let _ = shell(serial, &format!("am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d 'file://{remote}' >/dev/null")).await;
    }
    Ok(true)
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
        std::fs::write(&small, (0..3_000_000u32).map(|i| (i.wrapping_mul(2654435761) >> 13) as u8).collect::<Vec<_>>()).unwrap();
        let up = send(store.clone(), "P", "测试机", &serial, &[small.to_string_lossy().into_owned()]).unwrap();
        let t = wait(up[0].id.clone()).await;
        println!("up: {} {} → {}", t.status, t.error, t.remote_path);
        assert_eq!(t.status, "done");
        assert_eq!(remote_size(&serial, &t.remote_path).await, Some(3_000_000));
        let back = pull(store.clone(), "P", "测试机", &serial, &[(t.remote_path.clone(), 3_000_000)], &dir.join("back")).unwrap();
        let b = wait(back[0].id.clone()).await;
        println!("down: {} → {}", b.status, b.local_path);
        assert_eq!(std::fs::metadata(&b.local_path).unwrap().len(), 3_000_000);
        // 2. a big one, cancelled half way: nothing left on the phone
        let big = dir.join("big.bin");
        // Random bytes: adb compresses, so anything regular would be copied before the first poll.
        let mut rnd = vec![0u8; 60_000_000];
        std::io::Read::read_exact(&mut std::fs::File::open("/dev/urandom").unwrap(), &mut rnd).unwrap();
        std::fs::write(&big, rnd).unwrap();
        let up2 = send(store.clone(), "P", "测试机", &serial, &[big.to_string_lossy().into_owned()]).unwrap();
        let mut seen = 0;
        for _ in 0..100 {
            tokio::time::sleep(Duration::from_millis(300)).await;
            seen = live().lock().unwrap().get(&up2[0].id).map(|l| l.done).unwrap_or(0);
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
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn names_on_the_phone() {
        assert_eq!(phone_name("报价单.pdf", 1), "报价单.pdf");
        assert_eq!(phone_name("a'b.png", 2), "file-2.png");
        assert_eq!(phone_name("$x", 3), "file-3");
        assert_eq!(with_suffix("a.png", 1), "a (1).png");
        assert_eq!(with_suffix("README", 2), "README (2)");
        assert_eq!(with_suffix(".env", 1), ".env (1)");
    }

    #[test]
    fn errors_people_can_read() {
        assert_eq!(friendly("adb: error: failed to copy: No space left on device"), "空间不够了");
        assert_eq!(friendly("error: device offline"), "手机断开了：检查 USB 线或网络后再试");
    }
}
