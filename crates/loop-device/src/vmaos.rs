//! vmaos cloud phones (https://openapi.vmaos.com): OpenAPI signing, ADB sessions and the SSH
//! tunnel that makes a cloud phone an ordinary adb endpoint (`127.0.0.1:<port>`), plus the
//! one-time WebRTC connection ticket for its screen.
//!
//! Flow for ADB (doc: 34001 / getAdbSession):
//! 1. `POST /open-api/phone/adb/create` {phoneCodes, connectDurationMs, channelDurationMs,
//!    slidingEnabled} → sessionId (PREPARING).
//! 2. Poll `POST /open-api/adb-sessions/info` {id} until controlState = 1 (可连接) and the
//!    gateway / sshUsername / password are present.
//! 3. `ssh -N -L 127.0.0.1:<local>:<remote> <user>@<gateway>` with the password (via
//!    SSH_ASKPASS, never on the command line) and the gateway's pinned Ed25519 host key.
//! 4. `adb connect 127.0.0.1:<local>`.
//!
//! AK/SK stay on this computer (like model keys); the UI only ever sees tickets.

use crate::adb;
use anyhow::{Context, Result, anyhow, bail};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const BASE_URL: &str = "https://openapi.vmaos.com";

#[derive(Clone)]
pub struct Credentials {
    pub access_key: String,
    /// BASE64URL without padding, 43 characters (32 bytes).
    pub secret_key: String,
    pub base_url: String,
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Credentials").field("access_key", &self.access_key).field("secret_key", &"<hidden>").finish()
    }
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// The secret key decoded from BASE64URL (no padding).
fn decode_sk(sk: &str) -> Result<Vec<u8>> {
    use base64::Engine as _;
    let key = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(sk.trim()).context("SK 不是 BASE64URL（43 位）")?;
    if key.len() != 32 {
        bail!("SK 解码后应为 32 字节，实际 {}", key.len());
    }
    Ok(key)
}

/// RFC 3986 encoding for query names / values (unreserved characters kept).
fn enc(s: &str) -> String {
    let mut o = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            o.push(b as char);
        } else {
            o.push_str(&format!("%{b:02X}"));
        }
    }
    o
}

/// The canonical request (doc §3.2), one field per line.
pub fn canonical_request(access_key: &str, ts: i64, method: &str, url: &url::Url, content_type: &str, body: &[u8]) -> String {
    let path = if url.path().is_empty() { "/" } else { url.path() };
    let mut q: Vec<(String, String)> = url.query_pairs().map(|(k, v)| (enc(&k), enc(&v))).collect();
    q.sort();
    let query = q.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&");
    let host = match (url.host_str(), url.port()) {
        (Some(h), Some(p)) => format!("{}:{p}", h.to_ascii_lowercase()),
        (Some(h), None) => h.to_ascii_lowercase(),
        _ => String::new(),
    };
    [
        "HMAC-SHA-256".to_string(),
        access_key.to_string(),
        ts.to_string(),
        method.to_ascii_uppercase(),
        path.to_string(),
        query,
        host,
        content_type.trim().to_string(),
        hex::encode(Sha256::digest(body)),
    ]
    .join("\n")
}

pub fn sign(secret: &[u8], canonical: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).expect("hmac key");
    mac.update(canonical.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

pub struct Client {
    cred: Credentials,
    secret: Vec<u8>,
    http: reqwest::Client,
}

impl Client {
    pub fn new(cred: Credentials) -> Result<Client> {
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
        let secret = decode_sk(&cred.secret_key)?;
        let http = reqwest::Client::builder().timeout(Duration::from_secs(20)).build()?;
        Ok(Client { cred, secret, http })
    }

    /// Signed POST; returns `data` of the common envelope, or the platform's error message.
    pub async fn post(&self, path: &str, body: &Value) -> Result<Value> {
        let url = url::Url::parse(&format!("{}{}", self.cred.base_url.trim_end_matches('/'), path))?;
        let raw = serde_json::to_vec(body)?;
        let ts = now_ms();
        let ct = "application/json";
        let sig = sign(&self.secret, &canonical_request(&self.cred.access_key, ts, "POST", &url, ct, &raw));
        let res = self
            .http
            .post(url.clone())
            .header("Content-Type", ct)
            .header("X-API-Algorithm", "HMAC-SHA-256")
            .header("X-API-Access-Key", &self.cred.access_key)
            .header("X-API-Timestamp", ts.to_string())
            .header("X-API-Signature", sig)
            .body(raw)
            .send()
            .await
            .with_context(|| format!("请求 {path} 失败"))?;
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        let v: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "message": text.chars().take(200).collect::<String>() }));
        let ok = status.is_success() && v["code"].as_i64().map(|c| c / 1_000_000 == 200).unwrap_or(false);
        if !ok {
            let msg = v["message"].as_str().unwrap_or("").to_string();
            let hint = match status.as_u16() {
                401 => "（签名认证失败：检查 AK / SK 和电脑时间）",
                403 => "（租户无权执行该操作）",
                404 => "（会话不存在或不属于这个 AK 的租户）",
                409 => "（这台云机已有进行中的 ADB 任务或会话）",
                410 => "（ADB 授权已过期）",
                429 => "（请求太频繁）",
                _ => "",
            };
            bail!("云机接口 {path} 返回 {} {}{}", status.as_u16(), msg, hint);
        }
        Ok(v["data"].clone())
    }

    /// One-time WebRTC connection ticket for the phone's screen (doc §6).
    pub async fn connection_ticket(&self, phone_code: &str) -> Result<Value> {
        self.post("/open-api/phone/connection-ticket", &json!({ "phoneCode": phone_code, "durationMs": 60000 })).await
    }

    /// 34001: start preparing an ADB session. Returns the session id, also when one already
    /// exists for the phone (the platform rejects with that session's id).
    pub async fn create_adb_session(&self, phone_code: &str, channel_ms: i64) -> Result<String> {
        // The tenant's policy caps the durations (below the platform's 1 h / 2 d), and an
        // over-limit value is refused with 422. Try the wanted channel, then shorter ones;
        // sliding renewal keeps an active session alive anyway.
        let mut d = Value::Null;
        let mut last = None;
        for ch in [channel_ms, 86_400_000, 3_600_000, 600_000, 120_000] {
            let ch = ch.clamp(120_000, 172_800_000);
            for connect in [600_000i64, 30_000] {
                match self
                    .post(
                        "/open-api/phone/adb/create",
                        &json!({ "phoneCodes": [phone_code], "connectDurationMs": connect, "channelDurationMs": ch, "slidingEnabled": true }),
                    )
                    .await
                {
                    Ok(v) => {
                        d = v;
                        break;
                    }
                    Err(e) if format!("{e}").contains(" 422 ") => last = Some(e),
                    Err(e) => return Err(e),
                }
            }
            if !d.is_null() {
                break;
            }
        }
        if d.is_null() {
            return Err(last.unwrap_or_else(|| anyhow!("ADB 会话参数都被拒绝")));
        }
        if let Some(id) = d["acceptedTasks"][0]["sessionId"].as_str() {
            return Ok(id.to_string());
        }
        let rej = &d["rejectedTasks"][0];
        if let Some(id) = rej["sessionId"].as_str() {
            return Ok(id.to_string()); // an unfinished session for this phone: reuse it
        }
        bail!(
            "创建 ADB 会话被拒绝：{}",
            rej["reasonMessage"].as_str().or(rej["reason"].as_str()).or(rej["message"].as_str()).unwrap_or("未知原因")
        )
    }

    pub async fn adb_session(&self, id: &str) -> Result<AdbSession> {
        let d = self.post("/open-api/adb-sessions/info", &json!({ "id": id })).await?;
        Ok(serde_json::from_value(d).context("ADB 会话信息格式不对")?)
    }

    /// 34003: stop the phone's ADB session (idempotent).
    pub async fn stop_adb_session(&self, phone_code: &str) -> Result<()> {
        self.post("/open-api/phone/adb/stop", &json!({ "phoneCodes": [phone_code] })).await.map(|_| ())
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Gateway {
    pub host: String,
    pub port: u16,
    pub host_key: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OsCommands {
    pub ssh_tunnel: String,
    pub adb_connect: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdbSession {
    pub id: String,
    pub phone_code: Option<String>,
    /// 0 待连接 1 连接中 2 中断 3 已取消
    pub status: i64,
    /// 0 准备中 1 可连接 2 停止处理中 3 已关闭
    pub control_state: i64,
    pub channel_expires_at: Option<String>,
    pub hard_expires_at: Option<String>,
    pub ssh_username: String,
    pub password: Option<String>,
    pub gateway: Option<Gateway>,
    pub macos: Option<OsCommands>,
    pub linux: Option<OsCommands>,
    pub windows: Option<OsCommands>,
}

impl AdbSession {
    pub fn ready(&self) -> bool {
        self.control_state == 1 && self.password.is_some() && self.gateway.is_some()
    }

    /// The remote end of the tunnel (`-L local:<this>`), from the platform's own command;
    /// the doc says the tunnel serves adb on 5555.
    pub fn remote_target(&self) -> String {
        let cmd = self.macos.as_ref().or(self.linux.as_ref()).or(self.windows.as_ref()).map(|c| c.ssh_tunnel.as_str()).unwrap_or("");
        parse_forward_target(cmd).unwrap_or_else(|| "127.0.0.1:5555".into())
    }
}

/// `ssh ... -L 0.0.0.0:5555:127.0.0.1:5555 ...` → `127.0.0.1:5555` (host:port after the local part).
pub fn parse_forward_target(cmd: &str) -> Option<String> {
    let mut it = cmd.split_whitespace();
    while let Some(w) = it.next() {
        let spec = if w == "-L" { it.next()? } else if let Some(s) = w.strip_prefix("-L") { s } else { continue };
        let parts: Vec<&str> = spec.split(':').collect();
        // [bind:]port:host:hostport
        if parts.len() >= 3 {
            let n = parts.len();
            return Some(format!("{}:{}", parts[n - 2], parts[n - 1]));
        }
    }
    None
}

/// A running SSH tunnel for one cloud phone.
struct Tunnel {
    child: tokio::process::Child,
    local_port: u16,
    session_id: String,
}

/// Keeps one SSH tunnel per cloud phone alive and adb-connected.
#[derive(Default)]
pub struct Tunnels {
    map: Mutex<HashMap<String, Arc<tokio::sync::Mutex<Option<Tunnel>>>>>,
}

fn free_port() -> Result<u16> {
    let l = std::net::TcpListener::bind("127.0.0.1:0")?;
    Ok(l.local_addr()?.port())
}

fn ssh_dir() -> PathBuf {
    std::env::temp_dir().join("loop-cloud-ssh")
}

impl Tunnels {
    /// Make sure `phone_code` is reachable over adb; returns the adb serial `127.0.0.1:<port>`.
    pub async fn ensure(&self, client: &Client, phone_code: &str) -> Result<String> {
        let slot = self.map.lock().unwrap().entry(phone_code.to_string()).or_default().clone();
        let mut g = slot.lock().await;
        if let Some(t) = g.as_mut() {
            if t.child.try_wait().ok().flatten().is_none() {
                let serial = format!("127.0.0.1:{}", t.local_port);
                if adb::list_devices().await.map(|l| l.iter().any(|d| d.serial == serial && d.state == "device")).unwrap_or(false) {
                    return Ok(serial);
                }
                let _ = adb::connect(&serial).await;
                return Ok(serial);
            }
            *g = None; // tunnel died: build a new one
        }
        let id = client.create_adb_session(phone_code, 172_800_000).await?;
        // Wait for the platform to prepare the session (usually a few seconds).
        let mut s = client.adb_session(&id).await?;
        for _ in 0..40 {
            if s.ready() || s.control_state >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(1500)).await;
            s = client.adb_session(&id).await?;
        }
        if !s.ready() {
            bail!("云机 {phone_code} 的 ADB 会话没有就绪（状态 {} / {}）", s.control_state, s.status);
        }
        let gw = s.gateway.clone().unwrap();
        let local_port = free_port()?;
        let child = spawn_ssh(&gw, &s.ssh_username, s.password.as_deref().unwrap(), local_port, &s.remote_target(), phone_code)?;
        let serial = format!("127.0.0.1:{local_port}");
        *g = Some(Tunnel { child, local_port, session_id: id });
        // Wait for the tunnel to listen, then adb connect.
        let mut last = anyhow!("隧道没有建立");
        for _ in 0..30 {
            tokio::time::sleep(Duration::from_millis(700)).await;
            if let Some(t) = g.as_mut() {
                if let Ok(Some(st)) = t.child.try_wait() {
                    *g = None;
                    bail!("SSH 隧道退出了（{st}）：检查网络能否连到 {}:{}", gw.host, gw.port);
                }
            }
            match adb::connect(&serial).await {
                Ok(_) => return Ok(serial),
                Err(e) => last = e,
            }
        }
        Err(last.context(format!("adb 连不上云机 {phone_code}")))
    }

    pub fn serial_of(&self, phone_code: &str) -> Option<String> {
        let slot = self.map.lock().unwrap().get(phone_code).cloned()?;
        let g = slot.try_lock().ok()?;
        g.as_ref().map(|t| format!("127.0.0.1:{}", t.local_port))
    }

    /// Close the tunnel (and the adb connection); `stop_session` also ends it on the platform.
    pub async fn close(&self, client: Option<&Client>, phone_code: &str) {
        let slot = self.map.lock().unwrap().remove(phone_code);
        if let Some(slot) = slot {
            if let Some(mut t) = slot.lock().await.take() {
                let _ = adb::disconnect(&format!("127.0.0.1:{}", t.local_port)).await;
                let _ = t.child.kill().await;
                log::info!("closed tunnel for {phone_code} (session {})", t.session_id);
            }
        }
        if let Some(c) = client {
            let _ = c.stop_adb_session(phone_code).await;
        }
    }
}

/// `ssh -N -L 127.0.0.1:<local>:<target> user@host -p port` with the password through
/// SSH_ASKPASS and the gateway's host key pinned in a private known_hosts file.
fn spawn_ssh(gw: &Gateway, user: &str, password: &str, local_port: u16, target: &str, tag: &str) -> Result<tokio::process::Child> {
    let dir = ssh_dir();
    std::fs::create_dir_all(&dir)?;
    let safe: String = tag.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect();
    let known = dir.join(format!("known_hosts_{safe}"));
    let host_entry = if gw.port == 22 { gw.host.clone() } else { format!("[{}]:{}", gw.host, gw.port) };
    let key = gw.host_key.trim();
    let key = if key.starts_with("ssh-") { key.to_string() } else { format!("ssh-ed25519 {key}") };
    std::fs::write(&known, format!("{host_entry} {key}\n"))?;
    // Askpass helper: prints the password from an env var (no password in argv or on disk).
    #[cfg(unix)]
    let askpass = {
        let p = dir.join("askpass.sh");
        std::fs::write(&p, "#!/bin/sh\nprintf '%s\\n' \"$LOOP_SSH_PASSWORD\"\n")?;
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o700))?;
        p
    };
    #[cfg(windows)]
    let askpass = {
        let p = dir.join("askpass.cmd");
        std::fs::write(&p, "@echo off\r\necho %LOOP_SSH_PASSWORD%\r\n")?;
        p
    };
    let ssh = if cfg!(windows) { "ssh.exe" } else { "ssh" };
    let mut cmd = tokio::process::Command::new(ssh);
    cmd.args([
        "-N",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        &format!("UserKnownHostsFile={}", known.display()),
        "-o",
        "PreferredAuthentications=password,keyboard-interactive",
        "-o",
        "PubkeyAuthentication=no",
        "-o",
        "NumberOfPasswordPrompts=1",
        "-p",
        &gw.port.to_string(),
        "-L",
        &format!("127.0.0.1:{local_port}:{target}"),
        &format!("{user}@{}", gw.host),
    ])
    .env("SSH_ASKPASS", &askpass)
    .env("SSH_ASKPASS_REQUIRE", "force")
    .env("DISPLAY", ":0")
    .env("LOOP_SSH_PASSWORD", password)
    .stdin(std::process::Stdio::null())
    .stdout(std::process::Stdio::null())
    .stderr(std::process::Stdio::piped())
    .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    let mut child = cmd.spawn().context("启动 ssh 失败：需要系统自带的 OpenSSH")?;
    if let Some(err) = child.stderr.take() {
        let tag = tag.to_string();
        tokio::spawn(async move {
            use tokio::io::AsyncBufReadExt;
            let mut lines = tokio::io::BufReader::new(err).lines();
            while let Ok(Some(l)) = lines.next_line().await {
                log::warn!("[ssh {tag}] {l}");
            }
        });
    }
    Ok(child)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_and_signature_are_stable() {
        let url = url::Url::parse("https://OpenAPI.vmaos.com:443/open-api/phone/connection-ticket?b=2&a=1 x").unwrap();
        let c = canonical_request("AK1", 1_700_000_000_000, "post", &url, " application/json ", b"{}");
        let lines: Vec<&str> = c.lines().collect();
        assert_eq!(lines[0], "HMAC-SHA-256");
        assert_eq!(lines[3], "POST");
        assert_eq!(lines[4], "/open-api/phone/connection-ticket");
        assert_eq!(lines[5], "a=1%20x&b=2", "re-encoded and sorted");
        assert_eq!(lines[6], "openapi.vmaos.com", "lowercase, default port removed");
        assert_eq!(lines[7], "application/json");
        assert_eq!(lines[8], "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
        let sig = sign(&[7u8; 32], &c);
        assert_eq!(sig.len(), 64);
        assert!(sig.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
    }

    #[test]
    fn sk_and_forward_parsing() {
        assert!(decode_sk("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").is_ok());
        assert!(decode_sk("short").is_err());
        assert_eq!(parse_forward_target("ssh -N -L 0.0.0.0:5555:127.0.0.1:5555 -p 22 adb_100@gw").as_deref(), Some("127.0.0.1:5555"));
        assert_eq!(parse_forward_target("ssh -L5555:10.0.0.3:5555 x@y").as_deref(), Some("10.0.0.3:5555"));
        assert_eq!(parse_forward_target("ssh x@y"), None);
    }
}
