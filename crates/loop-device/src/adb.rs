use anyhow::{Context, Result, anyhow};
use serde::Serialize;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::RwLock;
use tokio::process::Command;

/// Where Loop installs its own copy of adb (platform-tools): `~/.loop/platform-tools`.
pub fn loop_platform_tools() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(|h| PathBuf::from(h).join(".loop").join("platform-tools"))
}

fn adb_exe() -> &'static str {
    if cfg!(windows) { "adb.exe" } else { "adb" }
}

/// Every place adb may be, in order of preference. GUI apps on macOS don't inherit the shell
/// PATH, so well-known locations are probed before PATH.
pub fn adb_candidates() -> Vec<PathBuf> {
    let exe = adb_exe();
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(p) = CHOSEN.read().unwrap().clone() {
        candidates.push(p);
    }
    if let Ok(p) = std::env::var("ECHO_HAND_ADB") {
        candidates.push(p.into());
    }
    if let Some(d) = loop_platform_tools() {
        candidates.push(d.join(exe));
    }
    for var in ["ANDROID_HOME", "ANDROID_SDK_ROOT"] {
        if let Ok(p) = std::env::var(var) {
            candidates.push(PathBuf::from(p).join("platform-tools").join(exe));
        }
    }
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        let home = PathBuf::from(home);
        candidates.push(home.join("Library/Android/sdk/platform-tools").join(exe));
        candidates.push(home.join("Android/Sdk/platform-tools").join(exe));
        candidates.push(
            home.join("AppData/Local/Android/Sdk/platform-tools")
                .join(exe),
        );
    }
    candidates.push("/opt/homebrew/bin/adb".into());
    candidates.push("/usr/local/bin/adb".into());
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            candidates.push(dir.join(exe));
        }
    }
    candidates
}

/// A path set by the user or by Loop's installer (settings → adb.path); tried first.
static CHOSEN: RwLock<Option<PathBuf>> = RwLock::new(None);
static RESOLVED: RwLock<Option<PathBuf>> = RwLock::new(None);

/// Use this adb from now on (after installing it or the user picking a file).
pub fn set_adb_path(p: Option<PathBuf>) {
    *CHOSEN.write().unwrap() = p;
    *RESOLVED.write().unwrap() = None;
}

/// Look again (e.g. after adb was installed while Loop was running).
pub fn reresolve_adb() -> Option<PathBuf> {
    *RESOLVED.write().unwrap() = None;
    let p = adb_path();
    p.is_file().then_some(p)
}

/// The adb binary to run: the first candidate that exists, else plain `adb` (PATH lookup).
pub fn adb_path() -> PathBuf {
    if let Some(p) = RESOLVED.read().unwrap().clone() {
        return p;
    }
    let p = adb_candidates()
        .into_iter()
        .find(|p| p.is_file())
        .unwrap_or_else(|| PathBuf::from(adb_exe()));
    *RESOLVED.write().unwrap() = Some(p.clone());
    p
}

pub fn adb_cmd() -> Command {
    let mut c = Command::new(adb_path());
    c.env_remove("LOOP_ANDROID_TOKEN");
    c.stdin(Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW: don't flash a console for every adb call.
        c.creation_flags(0x0800_0000);
    }
    c
}

/// Run adb with args, return stdout. Non-zero exit becomes an error carrying stderr.
pub async fn run(args: &[&str]) -> Result<String> {
    let out = adb_cmd()
        .args(args)
        .output()
        .await
        .with_context(|| format!("failed to execute adb at {}", adb_path().display()))?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(anyhow!(
            "adb {} failed: {}{}",
            args.join(" "),
            stderr.trim(),
            stdout.trim()
        ));
    }
    Ok(stdout)
}

/// Like [`run`] but returns raw stdout bytes (for `exec-out screencap -p`).
pub async fn run_bytes(args: &[&str]) -> Result<Vec<u8>> {
    let out = adb_cmd()
        .args(args)
        .output()
        .await
        .with_context(|| format!("failed to execute adb at {}", adb_path().display()))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(anyhow!("adb {} failed: {}", args.join(" "), stderr.trim()));
    }
    Ok(out.stdout)
}

/// An adb error that means the phone went away (a cloud phone's tunnel reconnecting, a cable, a
/// Wi-Fi hiccup), not that the command was wrong.
pub fn is_lost(err: &str) -> bool {
    let e = err.to_ascii_lowercase();
    // `adb: device '127.0.0.1:62002' not found` (a shell's "inaccessible or not found" is not this).
    if e.contains("device '") && e.contains("' not found") {
        return true;
    }
    [
        "device offline",
        "no devices/emulators found",
        "error: closed",
        "connection refused",
        "failed to connect",
        "protocol fault",
        "connection reset",
        "broken pipe",
    ]
    .iter()
    .any(|x| e.contains(x))
}

static WAIT_BACK_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(90_000);

/// How long work on a phone waits for it to come back before giving up (0: not at all).
pub fn set_wait_back(d: std::time::Duration) {
    WAIT_BACK_MS.store(d.as_millis() as u64, std::sync::atomic::Ordering::SeqCst);
}

pub fn wait_back_limit() -> std::time::Duration {
    std::time::Duration::from_millis(WAIT_BACK_MS.load(std::sync::atomic::Ordering::SeqCst))
}

/// Phones that work is waiting for right now: serial → when the wait began (ms since the epoch).
/// The UI shows "手机断了，在等它回来" from this, so a wait is never silent.
static WAITING: std::sync::Mutex<Vec<(String, u64)>> = std::sync::Mutex::new(Vec::new());

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// When the wait for `serial` began (ms since the epoch), if work is waiting for it.
pub fn waiting_since(serial: &str) -> Option<u64> {
    WAITING
        .lock()
        .unwrap()
        .iter()
        .find(|(s, _)| s == serial)
        .map(|(_, t)| *t)
}

/// Serials being waited for (to notice when that changes).
pub fn waiting_serials() -> Vec<String> {
    let mut v: Vec<String> = WAITING
        .lock()
        .unwrap()
        .iter()
        .map(|(s, _)| s.clone())
        .collect();
    v.sort();
    v
}

/// Marks a phone as waited for until dropped, whichever way the wait ends. Several jobs waiting for
/// one phone count once; the first one's start time is kept until the last is done.
struct WaitMark(String);

impl WaitMark {
    fn new(serial: &str) -> Self {
        let mut w = WAITING.lock().unwrap();
        // One entry per waiter: the oldest start time shows.
        w.push((serial.to_string(), epoch_ms()));
        WaitMark(serial.to_string())
    }
}

impl Drop for WaitMark {
    fn drop(&mut self) {
        let mut w = WAITING.lock().unwrap();
        if let Some(i) = w.iter().position(|(s, _)| *s == self.0) {
            w.remove(i);
        }
    }
}

/// All the time work has spent in [`wait_back`] so far (ms): what a task took, less this, is the task's own time.
static WAITED_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn waited_ms() -> u64 {
    WAITED_MS.load(std::sync::atomic::Ordering::SeqCst)
}

/// Adds the time it lives to [`waited_ms`].
struct WaitedTimer(std::time::Instant);

impl Drop for WaitedTimer {
    fn drop(&mut self) {
        WAITED_MS.fetch_add(
            self.0.elapsed().as_millis() as u64,
            std::sync::atomic::Ordering::SeqCst,
        );
    }
}

/// Wait for a phone that went away to answer again, reconnecting a network one (`host:port`)
/// meanwhile. True when it is back within [`wait_back_limit`].
pub async fn wait_back(serial: &str) -> bool {
    let limit = wait_back_limit();
    if limit.is_zero() {
        return false;
    }
    let _mark = WaitMark::new(serial);
    let _timer = WaitedTimer(std::time::Instant::now());
    log::info!(
        "phone {serial} went away, waiting up to {}s for it",
        limit.as_secs()
    );
    let until = std::time::Instant::now() + limit;
    loop {
        if serial.contains(':') {
            let _ = connect(serial).await;
        }
        if run_serial(serial, &["get-state"])
            .await
            .is_ok_and(|s| s.trim() == "device")
        {
            log::info!("phone {serial} is back");
            return true;
        }
        if std::time::Instant::now() >= until {
            log::warn!("phone {serial} did not come back in {}s", limit.as_secs());
            return false;
        }
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    }
}

pub async fn run_serial(serial: &str, args: &[&str]) -> Result<String> {
    let mut full = vec!["-s", serial];
    full.extend_from_slice(args);
    run(&full).await
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdbDevice {
    pub serial: String,
    /// device / offline / unauthorized / ...
    pub state: String,
    pub model: Option<String>,
    pub product: Option<String>,
    /// usb or tcp (WiFi / remote / cloud phone)
    pub transport: String,
}

pub fn parse_devices(output: &str) -> Vec<AdbDevice> {
    output
        .lines()
        .skip_while(|l| !l.starts_with("List of devices"))
        .skip(1)
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let serial = parts.next()?.to_string();
            let state = parts.next()?.to_string();
            let mut model = None;
            let mut product = None;
            for kv in parts {
                if let Some(v) = kv.strip_prefix("model:") {
                    model = Some(v.replace('_', " "));
                } else if let Some(v) = kv.strip_prefix("product:") {
                    product = Some(v.to_string());
                }
            }
            let transport = if serial.contains(':') || serial.contains("._adb-tls-connect._tcp") {
                "tcp"
            } else {
                "usb"
            }
            .to_string();
            Some(AdbDevice {
                serial,
                state,
                model,
                product,
                transport,
            })
        })
        .collect()
}

pub async fn list_devices() -> Result<Vec<AdbDevice>> {
    Ok(parse_devices(&run(&["devices", "-l"]).await?))
}

/// Android 11+ prompts for the one-time code on stdin. Neither argv nor errors contain it.
pub async fn pair(addr: &str, code: &str) -> Result<()> {
    pair_with(adb_cmd(), addr, code).await
}

async fn pair_with(mut cmd: Command, addr: &str, code: &str) -> Result<()> {
    use tokio::io::AsyncWriteExt;
    let socket: std::net::SocketAddr = addr
        .trim()
        .parse()
        .map_err(|_| anyhow!("请填写配对弹窗中的 IP 地址和端口"))?;
    anyhow::ensure!(
        socket.port() != 0 && !socket.ip().is_unspecified(),
        "配对地址无效"
    );
    anyhow::ensure!(
        code.len() == 6 && code.bytes().all(|b| b.is_ascii_digit()),
        "请填写 6 位数字配对码"
    );
    let output = tokio::time::timeout(std::time::Duration::from_secs(15), async {
        let mut child = cmd
            .args(["pair", &socket.to_string()])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .context("无法启动 ADB，请检查平台工具")?;
        let mut stdin = child.stdin.take().context("无法写入配对码")?;
        stdin.write_all(code.as_bytes()).await?;
        stdin.write_all(b"\n").await?;
        drop(stdin);
        Ok::<_, anyhow::Error>(child.wait_with_output().await?)
    })
    .await
    .context("配对超时，请确认手机和电脑连接同一 Wi-Fi，重新打开配对弹窗")??;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if output.status.success()
        && (stdout.contains("Successfully paired to ")
            || stderr.contains("Successfully paired to "))
    {
        return Ok(());
    }
    if stderr.contains("unknown command") || stdout.contains("unknown command") {
        anyhow::bail!("当前 ADB 不支持无线配对，请更新 Android 平台工具");
    }
    if stderr.contains("refused") || stdout.contains("refused") {
        anyhow::bail!("配对端口已关闭，请重新打开配对弹窗并填写新端口");
    }
    anyhow::bail!("配对失败，请核对配对端口和 6 位配对码，过期后重新获取")
}

/// 同一帧派生设备连接标识和早期无线配对记录使用的摘要。
pub fn device_keys(values: &str) -> Option<(String, String)> {
    use sha2::{Digest, Sha256};
    let mut parts = values.lines().map(str::trim);
    let hw = parts.next()?;
    let user = parts.next()?;
    if !(4..=128).contains(&hw.len())
        || hw.eq_ignore_ascii_case("unknown")
        || matches!(hw, "null" | "0123456789ABCDEF")
        || hw.chars().all(|v| v == '0')
        || user.len() != 16
        || !user.bytes().all(|c| c.is_ascii_hexdigit())
        || user == "0000000000000000"
        || parts.next().is_some()
    {
        return None;
    }
    Some((
        hex::encode(Sha256::digest(format!("loop-phone-v1\n{hw}\n{user}"))),
        hex::encode(Sha256::digest(format!("{hw}|{user}"))),
    ))
}

pub async fn probe_keys(serial: &str) -> Option<(String, String)> {
    let raw = tokio::time::timeout(
        std::time::Duration::from_secs(4),
        run_serial(
            serial,
            &[
                "shell",
                "getprop ro.serialno; settings get secure android_id",
            ],
        ),
    )
    .await
    .ok()?
    .ok()?;
    device_keys(&raw)
}

pub async fn device_key(serial: &str) -> Option<String> {
    probe_keys(serial).await.map(|(_, legacy)| legacy)
}

/// `adb connect host:port` reports failures on stdout with exit code 0, so inspect the text.
pub async fn connect(addr: &str) -> Result<String> {
    let out = run(&["connect", addr]).await?;
    let t = out.trim().to_string();
    if t.contains("connected to") {
        Ok(t)
    } else {
        Err(anyhow!(t))
    }
}

pub async fn disconnect(addr: &str) -> Result<String> {
    Ok(run(&["disconnect", addr]).await?.trim().to_string())
}

/// Switch a USB-connected device to WiFi ADB and connect to it. Returns the new serial.
pub async fn enable_wifi(serial: &str) -> Result<String> {
    let route = run_serial(serial, &["shell", "ip", "route"]).await?;
    let ip = route
        .lines()
        .filter(|l| l.contains("wlan"))
        .find_map(|l| {
            let mut it = l.split_whitespace();
            while let Some(tok) = it.next() {
                if tok == "src" {
                    return it.next().map(str::to_string);
                }
            }
            None
        })
        .ok_or_else(|| anyhow!("no WiFi IP found on {serial}; is WiFi on?"))?;
    run_serial(serial, &["tcpip", "5555"]).await?;
    let addr = format!("{ip}:5555");
    // adbd restarts in tcp mode; give it a moment.
    for _ in 0..10 {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        if connect(&addr).await.is_ok() {
            return Ok(addr);
        }
    }
    Err(anyhow!(
        "switched {serial} to tcpip but could not connect to {addr}"
    ))
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_phone_waited_for_is_marked_until_the_wait_is_over() {
        // Names no other test uses: the registry is shared by the whole process.
        let (a, b) = ("test-wait-a:1", "test-wait-b:2");
        assert!(super::waiting_since(a).is_none());
        let m1 = super::WaitMark::new(a);
        let t1 = super::waiting_since(a).expect("waiting");
        assert!(t1 > 1_600_000_000_000, "a time in ms since the epoch");
        // A second job waiting for the same phone doesn't move the start time, and the mark stays until the last one is done.
        let m2 = super::WaitMark::new(a);
        let m3 = super::WaitMark::new(b);
        assert_eq!(super::waiting_since(a), Some(t1));
        assert!(super::waiting_serials().contains(&b.to_string()));
        drop(m1);
        assert!(super::waiting_since(a).is_some());
        drop(m2);
        assert!(super::waiting_since(a).is_none());
        assert!(super::waiting_since(b).is_some());
        drop(m3);
        assert!(
            !super::waiting_serials()
                .iter()
                .any(|s| s.starts_with("test-wait-"))
        );
    }

    #[test]
    fn tells_a_phone_that_went_away_from_a_wrong_command() {
        for lost in [
            "adb -s 127.0.0.1:62002 shell input tap 1 2 failed: adb: device '127.0.0.1:62002' not found",
            "adb: device offline",
            "error: no devices/emulators found",
            "error: closed",
            "failed to connect to '127.0.0.1:53648': Connection refused",
        ] {
            assert!(super::is_lost(lost), "{lost}");
        }
        // The command's fault, not the phone's.
        for wrong in [
            "/system/bin/sh: inptu: inaccessible or not found",
            "Error: Unknown command: cancel",
            "Security exception: permission denied",
            "Package com.zhihu.android not found",
        ] {
            assert!(!super::is_lost(wrong), "{wrong}");
        }
    }

    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn pairing_keeps_code_off_argv_and_out_of_errors() {
        let stub = |script: &str| {
            let mut cmd = Command::new("sh");
            cmd.args(["-c", script, "adb"]);
            cmd
        };
        let addr = "192.168.1.10:37002";
        let ok = stub(
            r#"read code
            test "$#" = 2 && test "$1" = pair && test "$2" = 192.168.1.10:37002 && test "$code" = 012345 && echo 'Enter pairing code: Successfully paired to 192.168.1.10:37002'"#,
        );
        pair_with(ok, addr, "012345").await.unwrap();
        for script in [
            "read code; echo failed $code",
            "read code; echo refused $code >&2; exit 1",
        ] {
            let err = pair_with(stub(script), addr, "012345").await.unwrap_err();
            assert!(!format!("{err:#}").contains("012345"));
        }
        for (host, code) in [
            ("host", "012345"),
            ("1.2.3.4:0", "012345"),
            (addr, "12x456"),
            (addr, "12345"),
        ] {
            assert!(pair_with(stub("exit 0"), host, code).await.is_err());
        }
    }

    #[test]
    fn parses_device_list() {
        let out = "* daemon started successfully\nList of devices attached\n\
            R58M123 device usb:1-1 product:beyond1 model:SM_G973F device:beyond1 transport_id:1\n\
            192.168.1.20:5555 offline transport_id:2\n\
            emulator-5554 unauthorized\n\n";
        let d = parse_devices(out);
        assert_eq!(d.len(), 3);
        assert_eq!(d[0].model.as_deref(), Some("SM G973F"));
        assert_eq!(d[0].transport, "usb");
        assert_eq!(d[1].transport, "tcp");
        assert_eq!(d[1].state, "offline");
        assert_eq!(d[2].state, "unauthorized");
    }
}
