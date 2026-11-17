use anyhow::{anyhow, Context, Result};
use serde::Serialize;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::OnceLock;
use tokio::process::Command;

/// Locate the adb binary. GUI apps on macOS don't inherit the shell PATH, so we probe
/// well-known locations before falling back to plain `adb`.
pub fn adb_path() -> &'static PathBuf {
    static ADB: OnceLock<PathBuf> = OnceLock::new();
    ADB.get_or_init(|| {
        let exe = if cfg!(windows) { "adb.exe" } else { "adb" };
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Ok(p) = std::env::var("ECHO_HAND_ADB") {
            candidates.push(p.into());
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
            candidates.push(home.join("AppData/Local/Android/Sdk/platform-tools").join(exe));
        }
        candidates.push("/opt/homebrew/bin/adb".into());
        candidates.push("/usr/local/bin/adb".into());
        if let Some(path) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path) {
                candidates.push(dir.join(exe));
            }
        }
        candidates
            .into_iter()
            .find(|p| p.is_file())
            .unwrap_or_else(|| PathBuf::from(exe))
    })
}

pub fn adb_cmd() -> Command {
    let mut c = Command::new(adb_path());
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
        return Err(anyhow!("adb {} failed: {}{}", args.join(" "), stderr.trim(), stdout.trim()));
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
            let transport = if serial.contains(':') { "tcp" } else { "usb" }.to_string();
            Some(AdbDevice { serial, state, model, product, transport })
        })
        .collect()
}

pub async fn list_devices() -> Result<Vec<AdbDevice>> {
    Ok(parse_devices(&run(&["devices", "-l"]).await?))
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
    Err(anyhow!("switched {serial} to tcpip but could not connect to {addr}"))
}

#[cfg(test)]
mod tests {
    use super::*;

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
