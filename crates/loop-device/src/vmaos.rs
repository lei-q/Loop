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
//! A session has a limited life (channel B, renewed only by activity near its end, and an
//! absolute hard limit). Once it is over the gateway still accepts the SSH login but refuses the
//! forward ("administratively prohibited"), and 34001 keeps answering with the dead session's id.
//! So `Tunnels::ensure` checks the session, stops one that is over (34003) and creates a new one;
//! the new tunnel keeps the old local port when it can, so the adb serial usually stays the same.
//!
//! The gateway also drops a tunnel now and then ("closed by remote host") and keeps its forward for about
//! five minutes: every new forward on that session is refused until it lets go (D11: 550 warnings in one day,
//! phones offline for minutes, and re-signing the password only handed the channel back and forth). A tunnel
//! the gateway dropped is therefore not knocked on again: the session is ended (34003) and a new one made,
//! which comes up in under half a minute, at most once in `MIN_BETWEEN_NEW` so a gateway that keeps dropping
//! us is not hammered.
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
        f.debug_struct("Credentials")
            .field("access_key", &self.access_key)
            .field("secret_key", &"<hidden>")
            .finish()
    }
}

/// The platform says the session no longer exists or has expired (404 / 410).
fn gone(e: &anyhow::Error) -> bool {
    let m = format!("{e}");
    m.contains(" 404 ") || m.contains(" 410 ")
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// The secret key decoded from BASE64URL (no padding).
fn decode_sk(sk: &str) -> Result<Vec<u8>> {
    use base64::Engine as _;
    let key = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(sk.trim())
        .context("SK 不是 BASE64URL（43 位）")?;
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
pub fn canonical_request(
    access_key: &str,
    ts: i64,
    method: &str,
    url: &url::Url,
    content_type: &str,
    body: &[u8],
) -> String {
    let path = if url.path().is_empty() {
        "/"
    } else {
        url.path()
    };
    let mut q: Vec<(String, String)> = url.query_pairs().map(|(k, v)| (enc(&k), enc(&v))).collect();
    q.sort();
    let query = q
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&");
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
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .build()?;
        Ok(Client { cred, secret, http })
    }

    /// Signed POST; returns `data` of the common envelope, or the platform's error message.
    pub async fn post(&self, path: &str, body: &Value) -> Result<Value> {
        let url = url::Url::parse(&format!(
            "{}{}",
            self.cred.base_url.trim_end_matches('/'),
            path
        ))?;
        let raw = serde_json::to_vec(body)?;
        let ts = now_ms();
        let ct = "application/json";
        let sig = sign(
            &self.secret,
            &canonical_request(&self.cred.access_key, ts, "POST", &url, ct, &raw),
        );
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
        let v: Value = serde_json::from_str(&text)
            .unwrap_or_else(|_| json!({ "message": text.chars().take(200).collect::<String>() }));
        // Nine-digit codes: 200xxxxxx success, 202xxxxxx accepted (async tasks such as 34001).
        let ok = status.is_success()
            && v["code"]
                .as_i64()
                .map(|c| (200..300).contains(&(c / 1_000_000)))
                .unwrap_or(false);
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
        self.post(
            "/open-api/phone/connection-ticket",
            &json!({ "phoneCode": phone_code, "durationMs": 60000 }),
        )
        .await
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
            rej["reasonMessage"]
                .as_str()
                .or(rej["reason"].as_str())
                .or(rej["message"].as_str())
                .unwrap_or("未知原因")
        )
    }

    /// The phone's sessions, newest first (no passwords in this list). Sessions are listed by
    /// how they were created (`SYNC` / `ASYNC`); both are read.
    pub async fn adb_sessions(&self, phone_code: &str) -> Result<Vec<AdbSession>> {
        let mut all = vec![];
        for mode in ["SYNC", "ASYNC"] {
            all.extend(self.adb_sessions_by(phone_code, mode).await?);
        }
        all.sort_by(|a, b| b.id.len().cmp(&a.id.len()).then(b.id.cmp(&a.id)));
        Ok(all)
    }

    async fn adb_sessions_by(&self, phone_code: &str, mode: &str) -> Result<Vec<AdbSession>> {
        let d = self
            .post("/open-api/adb-sessions/query", &json!({ "scroller": { "cursor": null, "size": 20 }, "phoneCode": phone_code, "creationMode": mode }))
            .await?;
        Ok(serde_json::from_value(d["items"].clone()).unwrap_or_default())
    }

    pub async fn adb_session(&self, id: &str) -> Result<AdbSession> {
        let d = self
            .post("/open-api/adb-sessions/info", &json!({ "id": id }))
            .await?;
        serde_json::from_value(d).context("ADB 会话信息格式不对")
    }

    /// 34003: stop the phone's ADB session (idempotent).
    pub async fn stop_adb_session(&self, phone_code: &str) -> Result<()> {
        self.post(
            "/open-api/phone/adb/stop",
            &json!({ "phoneCodes": [phone_code] }),
        )
        .await
        .map(|_| ())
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
    #[serde(default)]
    pub connect_expires_at: Option<String>,
    pub channel_expires_at: Option<String>,
    pub hard_expires_at: Option<String>,
    #[serde(default)]
    pub first_connected_at: Option<String>,
    #[serde(default)]
    pub terminated_at: Option<String>,
    #[serde(default)]
    pub ssh_username: String,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub gateway: Option<Gateway>,
    #[serde(default)]
    pub macos: Option<OsCommands>,
    #[serde(default)]
    pub linux: Option<OsCommands>,
    #[serde(default)]
    pub windows: Option<OsCommands>,
}

/// Rebuild a session this long before it ends, rather than let the phone drop mid-task.
pub const RENEW_BEFORE_MS: i64 = 120_000;

impl AdbSession {
    pub fn ready(&self) -> bool {
        self.control_state == 1 && self.password.is_some() && self.gateway.is_some()
    }

    /// When the session stops working (ms since epoch): the earlier of the channel and the hard
    /// limit, and the first-connect deadline while it has never been connected.
    pub fn ends_at(&self) -> Option<i64> {
        let mut t: Vec<i64> = [&self.channel_expires_at, &self.hard_expires_at]
            .iter()
            .filter_map(|x| x.as_deref().and_then(parse_time))
            .collect();
        if self.first_connected_at.is_none()
            && let Some(c) = self.connect_expires_at.as_deref().and_then(parse_time)
        {
            t.push(c);
        }
        t.into_iter().min()
    }

    /// Over for good: stopping or closed, terminated, interrupted / canceled, or past its time.
    pub fn over(&self, now: i64) -> bool {
        self.control_state >= 2
            || self.terminated_at.is_some()
            || self.status >= 2
            || self.ends_at().map(|e| e <= now).unwrap_or(false)
    }

    /// Over, or ending within `RENEW_BEFORE_MS`.
    pub fn ending(&self, now: i64) -> bool {
        self.over(now)
            || self
                .ends_at()
                .map(|e| e - now < RENEW_BEFORE_MS)
                .unwrap_or(false)
    }

    /// The remote end of the tunnel (`-L local:<this>`), from the platform's own command;
    /// the doc says the tunnel serves adb on 5555.
    pub fn remote_target(&self) -> String {
        let cmd = self
            .macos
            .as_ref()
            .or(self.linux.as_ref())
            .or(self.windows.as_ref())
            .map(|c| c.ssh_tunnel.as_str())
            .unwrap_or("");
        parse_forward_target(cmd).unwrap_or_else(|| "127.0.0.1:5555".into())
    }
}

/// `ssh ... -L 0.0.0.0:5555:127.0.0.1:5555 ...` → `127.0.0.1:5555` (host:port after the local part).
pub fn parse_forward_target(cmd: &str) -> Option<String> {
    let mut it = cmd.split_whitespace();
    while let Some(w) = it.next() {
        let spec = if w == "-L" {
            it.next()?
        } else if let Some(s) = w.strip_prefix("-L") {
            s
        } else {
            continue;
        };
        let parts: Vec<&str> = spec.split(':').collect();
        // [bind:]port:host:hostport
        if parts.len() >= 3 {
            let n = parts.len();
            return Some(format!("{}:{}", parts[n - 2], parts[n - 1]));
        }
    }
    None
}

/// RFC 3339 time (`2026-11-20T08:00:00Z`, `…+08:00`, fractions allowed) → ms since epoch.
pub fn parse_time(s: &str) -> Option<i64> {
    let s = s.trim();
    let (date, rest) = s.split_once(['T', ' '])?;
    let mut d = date.split('-');
    let (y, mo, da): (i64, i64, i64) = (
        d.next()?.parse().ok()?,
        d.next()?.parse().ok()?,
        d.next()?.parse().ok()?,
    );
    // Split the clock from the zone: Z, +hh:mm or -hh:mm (none = UTC).
    let (clock, off_min) = if let Some(c) = rest.strip_suffix(['Z', 'z']) {
        (c, 0)
    } else if let Some(i) = rest.rfind(['+', '-']) {
        let (c, z) = rest.split_at(i);
        let sign = if z.starts_with('-') { -1 } else { 1 };
        let z = z[1..].replace(':', "");
        let (h, m) = (
            z.get(0..2)?.parse::<i64>().ok()?,
            z.get(2..4).unwrap_or("0").parse::<i64>().ok()?,
        );
        (c, sign * (h * 60 + m))
    } else {
        (rest, 0)
    };
    let mut c = clock.split(':');
    let (h, mi): (i64, i64) = (c.next()?.parse().ok()?, c.next()?.parse().ok()?);
    let sec: f64 = c.next().unwrap_or("0").parse().ok()?;
    // Days from civil (Howard Hinnant).
    let yy = if mo <= 2 { y - 1 } else { y };
    let era = if yy >= 0 { yy } else { yy - 399 } / 400;
    let yoe = yy - era * 400;
    let doy = (153 * (if mo > 2 { mo - 3 } else { mo + 9 }) + 2) / 5 + da - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(
        ((days * 86_400 + h * 3600 + mi * 60 - off_min * 60) as f64 * 1000.0 + sec * 1000.0) as i64,
    )
}

/// A running SSH tunnel for one cloud phone.
struct Tunnel {
    child: tokio::process::Child,
    local_port: u16,
    session: AdbSession,
    /// When the session was last read from the platform.
    checked: std::time::Instant,
    /// The gateway refused the forward ("administratively prohibited"): someone else holds
    /// this session's channel.
    refused: Arc<std::sync::atomic::AtomicBool>,
    /// The gateway ended the connection ("closed by remote host"): it keeps the forward for a while and refuses a new one
    /// on the same session. A tunnel that ended any other way (killed, our network, a keepalive that got no answer) is
    /// not that: the same session takes it back at once.
    closed: Arc<std::sync::atomic::AtomicBool>,
}

/// What the UI shows about a cloud phone's connection.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelInfo {
    pub serial: String,
    pub session_id: String,
    pub gateway: String,
    /// Ms since epoch when the session ends unless renewed (Loop opens a new one before that).
    pub ends_at: Option<i64>,
    pub hard_expires_at: Option<i64>,
    /// Sessions opened for this phone since Loop started (the first one included).
    pub sessions: u32,
}

/// Keeps one SSH tunnel per cloud phone alive and adb-connected.
#[derive(Default)]
pub struct Tunnels {
    map: Mutex<HashMap<String, Arc<tokio::sync::Mutex<Option<Tunnel>>>>>,
    info: Mutex<HashMap<String, TunnelInfo>>,
    /// When the session of a phone was last replaced (by us, after the gateway dropped the tunnel).
    replaced: Mutex<HashMap<String, std::time::Instant>>,
}

fn free_port() -> Result<u16> {
    let l = std::net::TcpListener::bind("127.0.0.1:0")?;
    Ok(l.local_addr()?.port())
}

/// `want` once nothing listens there (waiting up to `wait` for the old tunnel to let it go),
/// else any free port. Keeping the port keeps the phone's adb serial, so what runs on the phone
/// finds it again after a reconnect.
async fn port_or_free(want: Option<u16>, wait: Duration) -> Result<u16> {
    if let Some(p) = want.filter(|p| *p > 1024) {
        let until = std::time::Instant::now() + wait;
        loop {
            if std::net::TcpListener::bind(("127.0.0.1", p)).is_ok() {
                return Ok(p);
            }
            if std::time::Instant::now() >= until {
                log::info!("port {p} is still taken, the cloud phone gets a new adb serial");
                break;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }
    free_port()
}

/// How long a new tunnel waits for the port the phone had before.
const PORT_WAIT: Duration = Duration::from_secs(5);

/// How often a healthy tunnel's session is re-read from the platform.
const CHECK_EVERY: Duration = Duration::from_secs(120);

/// The least time between two replaced sessions of one phone.
const MIN_BETWEEN_NEW: Duration = Duration::from_secs(45);

/// What to do about a tunnel the gateway dropped.
#[derive(Debug, PartialEq)]
enum Replace {
    /// Take a session of its own now.
    Now,
    /// Too soon after the last replacement: try again after this long.
    Wait(Duration),
}

/// Whether a new session may be made now, given how long ago the last one was (none: never).
fn replacement(since_last: Option<Duration>) -> Replace {
    match since_last {
        Some(d) if d < MIN_BETWEEN_NEW => Replace::Wait(MIN_BETWEEN_NEW - d),
        _ => Replace::Now,
    }
}

fn ssh_dir() -> PathBuf {
    std::env::temp_dir().join("loop-cloud-ssh")
}

impl Tunnels {
    /// Make sure `phone_code` is reachable over adb; returns the adb serial `127.0.0.1:<port>`.
    /// `prefer_port`: the port it had before (e.g. saved on the phone row), kept when free so
    /// the serial doesn't change across restarts and session renewals.
    pub async fn ensure(
        &self,
        client: &Client,
        phone_code: &str,
        prefer_port: Option<u16>,
    ) -> Result<String> {
        let slot = self
            .map
            .lock()
            .unwrap()
            .entry(phone_code.to_string())
            .or_default()
            .clone();
        let mut g = slot.lock().await;
        let mut prefer = prefer_port;
        let mut old: Option<AdbSession> = None;
        let mut dropped = false;
        if let Some(t) = g.as_mut() {
            let serial = format!("127.0.0.1:{}", t.local_port);
            let alive = t.child.try_wait().ok().flatten().is_none();
            let online = alive
                && adb::list_devices()
                    .await
                    .map(|l| l.iter().any(|d| d.serial == serial && d.state == "device"))
                    .unwrap_or(false);
            // Re-read the session now and then, and right away when the phone is not online.
            if !online || t.checked.elapsed() >= CHECK_EVERY {
                match client.adb_session(&t.session.id).await {
                    Ok(s) => {
                        t.session = s;
                        t.checked = std::time::Instant::now();
                    }
                    Err(e) if gone(&e) => t.session.control_state = 3,
                    Err(e) => log::debug!("cloud phone {phone_code}: session check: {e:#}"),
                }
            }
            if alive && !t.session.ending(now_ms()) {
                if !online {
                    let _ = adb::connect(&serial).await;
                }
                return Ok(serial);
            }
            // The gateway ended the tunnel (or refused its forward): its session is not worth another knock.
            let dropped_now = t.closed.load(std::sync::atomic::Ordering::SeqCst)
                || t.refused.load(std::sync::atomic::Ordering::SeqCst);
            if dropped_now
                && !t.session.ending(now_ms())
                && let Replace::Wait(d) = replacement(
                    self.replaced
                        .lock()
                        .unwrap()
                        .get(phone_code)
                        .map(|at| at.elapsed()),
                )
            {
                bail!(
                    "云机 {phone_code} 的通道刚被网关断开，换过新会话没多久：{} 秒后再换",
                    d.as_secs() + 1
                );
            }
            log::info!(
                "cloud phone {phone_code}: session {} {}, opening a new tunnel",
                t.session.id,
                if t.session.ending(now_ms()) {
                    "is over or about to end"
                } else {
                    "lost its SSH tunnel"
                }
            );
            let mut t = g.take().unwrap();
            let _ = adb::disconnect(&serial).await;
            let _ = t.child.kill().await;
            let _ = t.child.wait().await;
            prefer = Some(t.local_port);
            dropped = t.closed.load(std::sync::atomic::Ordering::SeqCst)
                || t.refused.load(std::sync::atomic::Ordering::SeqCst);
            old = Some(t.session);
        }
        let ended = old.as_ref().is_some_and(|o| o.ending(now_ms()));
        let mut s = if dropped && !ended {
            let old_id = old.as_ref().map(|o| o.id.clone()).unwrap_or_default();
            self.replace_session(client, phone_code, &old_id).await?
        } else {
            self.open_session(client, phone_code, old).await?
        };
        // A tunnel left from before (Loop restarted) still holds the port: end it first, so the
        // phone keeps its adb serial. This must happen before port selection.
        kill_stray(phone_code);
        let local_port = port_or_free(prefer, PORT_WAIT).await?;
        let serial = format!("127.0.0.1:{local_port}");
        // A password the gateway turns down (the session was taken up by a tunnel from before a
        // restart): sign a new one and go again at once, on the same port, instead of reporting
        // the phone gone until the next check.
        for attempt in 0..2 {
            let gw = s.gateway.clone().unwrap();
            let refused = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let denied = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let closed = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let child = spawn_ssh(
                &gw,
                &s.ssh_username,
                s.password.as_deref().unwrap(),
                local_port,
                &s.remote_target(),
                phone_code,
                refused.clone(),
                denied.clone(),
                closed.clone(),
            )?;
            {
                let mut info = self.info.lock().unwrap();
                let n = info
                    .get(phone_code)
                    .map(|i| i.sessions + u32::from(i.session_id != s.id))
                    .unwrap_or(1);
                info.insert(
                    phone_code.to_string(),
                    TunnelInfo {
                        serial: serial.clone(),
                        session_id: s.id.clone(),
                        gateway: format!("{}:{}", gw.host, gw.port),
                        ends_at: s.ends_at(),
                        hard_expires_at: s.hard_expires_at.as_deref().and_then(parse_time),
                        sessions: n,
                    },
                );
            }
            *g = Some(Tunnel {
                child,
                local_port,
                session: s.clone(),
                checked: std::time::Instant::now(),
                refused,
                closed,
            });
            // Wait for the tunnel to listen, then adb connect.
            let mut last = anyhow!("隧道没有建立");
            let mut exited = None;
            for _ in 0..30 {
                tokio::time::sleep(Duration::from_millis(700)).await;
                if let Some(t) = g.as_mut()
                    && let Ok(Some(st)) = t.child.try_wait()
                {
                    if t.refused.load(std::sync::atomic::Ordering::SeqCst) {
                        bail!(
                            "云机 {phone_code} 的 ADB 通道被网关拒绝了（可能另一台电脑或另一个 Loop 在用同一个会话）；下次会换一个新会话"
                        );
                    }
                    exited = Some(st);
                    break;
                }
                match adb::connect(&serial).await {
                    Ok(_) => return Ok(serial),
                    Err(e) => last = e,
                }
            }
            let Some(st) = exited else {
                return Err(last.context(format!("adb 连不上云机 {phone_code}")));
            };
            if attempt == 0 && denied.load(std::sync::atomic::Ordering::SeqCst) {
                // Seen after a restart: the session a tunnel from before used no longer takes its
                // password. Signing a new one did not come through in practice (30 s), a new
                // session does in a few seconds: end this one and open another.
                log::info!(
                    "cloud phone {phone_code}: the gateway turned the password of session {} down, opening a new session",
                    s.id
                );
                match self.replace_session(client, phone_code, &s.id).await {
                    Ok(x) => {
                        s = x;
                        continue;
                    }
                    Err(e) => log::info!("cloud phone {phone_code}: new session: {e:#}"),
                }
            }
            bail!(
                "SSH 隧道退出了（{st}）：检查网络能否连到 {}:{}",
                gw.host,
                gw.port
            );
        }
        bail!("云机 {phone_code} 的 ADB 会话换了密码也连不上")
    }

    /// A session ready to tunnel through: `reuse` if it still has time left, else a new one.
    /// The platform allows one unfinished session per phone and answers 34001 with that one's
    /// id, even when it is past its time; such a session is stopped (34003) and created again.
    async fn open_session(
        &self,
        client: &Client,
        phone_code: &str,
        reuse: Option<AdbSession>,
    ) -> Result<AdbSession> {
        if let Some(r) = reuse
            && let Ok(s) = client.adb_session(&r.id).await
            && s.ready()
            && !s.ending(now_ms())
        {
            return Ok(s); // only the SSH side died
        }
        let mut last = anyhow!("没有拿到可用的 ADB 会话");
        for attempt in 0..5 {
            let id = match client.create_adb_session(phone_code, 172_800_000).await {
                Ok(id) => id,
                Err(e) => {
                    // A stop (or another task) for this phone is still running: wait and retry.
                    log::info!("cloud phone {phone_code}: create session: {e:#}");
                    last = e;
                    tokio::time::sleep(Duration::from_secs(4 + 3 * attempt)).await;
                    continue;
                }
            };
            // Wait for the platform to prepare it (usually a few seconds).
            let mut s = client.adb_session(&id).await?;
            for _ in 0..40 {
                if s.ready() || s.over(now_ms()) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(1500)).await;
                s = client.adb_session(&id).await?;
            }
            if s.ready() && !s.ending(now_ms()) {
                return Ok(s);
            }
            if !s.ending(now_ms()) {
                bail!(
                    "云机 {phone_code} 的 ADB 会话没有就绪（状态 {} / {}）",
                    s.control_state,
                    s.status
                );
            }
            // Over (or about to be): end it on the platform, wait for that, then create again.
            log::info!(
                "cloud phone {phone_code}: session {id} is over (control {}, status {}), stopping it",
                s.control_state,
                s.status
            );
            if let Err(e) = client.stop_adb_session(phone_code).await {
                log::info!("cloud phone {phone_code}: stop session {id}: {e:#}");
            }
            for _ in 0..20 {
                tokio::time::sleep(Duration::from_millis(1500)).await;
                match client.adb_session(&id).await {
                    Ok(x) if x.control_state == 2 => continue,
                    _ => break,
                }
            }
            last = anyhow!("云机 {phone_code} 的 ADB 会话已过期，新会话还没建好");
        }
        Err(last)
    }

    /// End the phone's session on the platform and make a new one (34003, then 34001): the way out of a session whose
    /// forward the gateway keeps refusing. The platform answers 34001 with the old session's id while that one is
    /// still being stopped, so this waits for the stop to finish first.
    async fn replace_session(
        &self,
        client: &Client,
        phone_code: &str,
        old_id: &str,
    ) -> Result<AdbSession> {
        self.replaced
            .lock()
            .unwrap()
            .insert(phone_code.to_string(), std::time::Instant::now());
        log::info!("cloud phone {phone_code}: replacing session {old_id} with a new one");
        if let Err(e) = client.stop_adb_session(phone_code).await {
            log::info!("cloud phone {phone_code}: stop session {old_id}: {e:#}");
        }
        if !old_id.is_empty() {
            for _ in 0..20 {
                tokio::time::sleep(Duration::from_millis(1500)).await;
                match client.adb_session(old_id).await {
                    Ok(x) if x.control_state == 2 => continue,
                    _ => break,
                }
            }
        }
        self.open_session(client, phone_code, None).await
    }

    /// Connection details for the UI (none before the first tunnel).
    pub fn info(&self, phone_code: &str) -> Option<TunnelInfo> {
        self.info.lock().unwrap().get(phone_code).cloned()
    }

    pub fn serial_of(&self, phone_code: &str) -> Option<String> {
        let slot = self.map.lock().unwrap().get(phone_code).cloned()?;
        let g = slot.try_lock().ok()?;
        g.as_ref().map(|t| format!("127.0.0.1:{}", t.local_port))
    }

    /// Close the tunnel (and the adb connection); `stop_session` also ends it on the platform.
    pub async fn close(&self, client: Option<&Client>, phone_code: &str) {
        self.info.lock().unwrap().remove(phone_code);
        let slot = self.map.lock().unwrap().remove(phone_code);
        if let Some(slot) = slot
            && let Some(mut t) = slot.lock().await.take()
        {
            let _ = adb::disconnect(&format!("127.0.0.1:{}", t.local_port)).await;
            let _ = t.child.kill().await;
            let _ = std::fs::remove_file(pid_file(phone_code));
            log::info!("closed tunnel for {phone_code} (session {})", t.session.id);
        }
        if let Some(c) = client {
            let _ = c.stop_adb_session(phone_code).await;
        }
    }
}

fn safe_tag(tag: &str) -> String {
    tag.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect()
}

fn pid_file(tag: &str) -> PathBuf {
    ssh_dir().join(format!("{}.pid", safe_tag(tag)))
}

/// A tunnel this computer started for the phone earlier and never closed (Loop was killed or
/// crashed): it still holds the session's channel, so a new tunnel would be refused. Ends it if
/// that process is still our ssh for this phone.
fn kill_stray(tag: &str) {
    let f = pid_file(tag);
    let Some(pid) = std::fs::read_to_string(&f)
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok())
    else {
        return;
    };
    let _ = std::fs::remove_file(&f);
    if pid == 0 || pid == std::process::id() {
        return;
    }
    #[cfg(unix)]
    {
        let cmd = std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "command="])
            .output();
        let line = cmd
            .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
            .unwrap_or_default();
        if line.contains("ssh") && line.contains(&format!("known_hosts_{}", safe_tag(tag))) {
            log::info!("ending a leftover tunnel for {tag} (pid {pid})");
            let _ = std::process::Command::new("kill")
                .arg(pid.to_string())
                .status();
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let out = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .creation_flags(0x0800_0000)
            .output();
        let line = out
            .map(|o| String::from_utf8_lossy(&o.stdout).to_ascii_lowercase())
            .unwrap_or_default();
        if line.contains("\"ssh.exe\"") {
            log::info!("ending a leftover tunnel for {tag} (pid {pid})");
            let _ = std::process::Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/F"])
                .creation_flags(0x0800_0000)
                .status();
        }
    }
}

/// `ssh -N -L 127.0.0.1:<local>:<target> user@host -p port` with the password through
/// SSH_ASKPASS and the gateway's host key pinned in a private known_hosts file.
/// 九个参数都是转发隧道的原样输入，一一对应 `ssh` 命令行上的位置；为它拼一个只用一次的
/// 结构体只是把同样的值挪个地方，反而更难对着 ssh 的参数核对。
#[allow(clippy::too_many_arguments)]
fn spawn_ssh(
    gw: &Gateway,
    user: &str,
    password: &str,
    local_port: u16,
    target: &str,
    tag: &str,
    refused: Arc<std::sync::atomic::AtomicBool>,
    denied: Arc<std::sync::atomic::AtomicBool>,
    closed: Arc<std::sync::atomic::AtomicBool>,
) -> Result<tokio::process::Child> {
    let dir = ssh_dir();
    std::fs::create_dir_all(&dir)?;
    let known = dir.join(format!("known_hosts_{}", safe_tag(tag)));
    let host_entry = if gw.port == 22 {
        gw.host.clone()
    } else {
        format!("[{}]:{}", gw.host, gw.port)
    };
    let key = gw.host_key.trim();
    let key = if key.starts_with("ssh-") {
        key.to_string()
    } else {
        format!("ssh-ed25519 {key}")
    };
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
    let mut child = cmd
        .spawn()
        .context("启动 ssh 失败：需要系统自带的 OpenSSH")?;
    if let Some(pid) = child.id() {
        let _ = std::fs::write(pid_file(tag), pid.to_string());
    }
    if let Some(err) = child.stderr.take() {
        let tag = tag.to_string();
        tokio::spawn(async move {
            use tokio::io::AsyncBufReadExt;
            let mut lines = tokio::io::BufReader::new(err).lines();
            while let Ok(Some(l)) = lines.next_line().await {
                let (is_refused, is_denied, is_closed) = ssh_line(&l);
                if is_refused {
                    refused.store(true, std::sync::atomic::Ordering::SeqCst);
                }
                if is_denied {
                    denied.store(true, std::sync::atomic::Ordering::SeqCst);
                }
                if is_closed {
                    closed.store(true, std::sync::atomic::Ordering::SeqCst);
                }
                log::warn!("[ssh {tag}] {l}");
            }
        });
    }
    Ok(child)
}

/// What an ssh stderr line says about the tunnel: (the forward was refused, the password was turned down, the gateway
/// closed the connection).
fn ssh_line(l: &str) -> (bool, bool, bool) {
    (
        l.contains("administratively prohibited"),
        l.contains("Permission denied"),
        l.contains("closed by remote host"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_new_tunnel_waits_for_the_port_the_phone_had() {
        // The old tunnel still listens, then lets go.
        let held = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = held.local_addr().unwrap().port();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(600));
            drop(held);
        });
        assert_eq!(
            port_or_free(Some(port), Duration::from_secs(3))
                .await
                .unwrap(),
            port,
            "same port, same adb serial"
        );
        // Never let go within the wait: any other port.
        let stuck = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let p2 = stuck.local_addr().unwrap().port();
        let got = port_or_free(Some(p2), Duration::from_millis(300))
            .await
            .unwrap();
        assert_ne!(got, p2);
        drop(stuck);
    }

    #[test]
    fn canonical_and_signature_are_stable() {
        let url = url::Url::parse(
            "https://OpenAPI.vmaos.com:443/open-api/phone/connection-ticket?b=2&a=1 x",
        )
        .unwrap();
        let c = canonical_request(
            "AK1",
            1_700_000_000_000,
            "post",
            &url,
            " application/json ",
            b"{}",
        );
        let lines: Vec<&str> = c.lines().collect();
        assert_eq!(lines[0], "HMAC-SHA-256");
        assert_eq!(lines[3], "POST");
        assert_eq!(lines[4], "/open-api/phone/connection-ticket");
        assert_eq!(lines[5], "a=1%20x&b=2", "re-encoded and sorted");
        assert_eq!(
            lines[6], "openapi.vmaos.com",
            "lowercase, default port removed"
        );
        assert_eq!(lines[7], "application/json");
        assert_eq!(
            lines[8],
            "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"
        );
        let sig = sign(&[7u8; 32], &c);
        assert_eq!(sig.len(), 64);
        assert!(
            sig.chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        );
    }

    #[test]
    fn times_and_session_life() {
        assert_eq!(parse_time("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_time("2026-11-20T08:00:00+08:00"),
            parse_time("2026-11-20T00:00:00Z")
        );
        assert_eq!(
            parse_time("2026-11-20T00:00:01.500Z").unwrap()
                - parse_time("2026-11-20T00:00:00Z").unwrap(),
            1500
        );
        assert_eq!(
            parse_time("2024-02-29T12:00:00-01:30").unwrap(),
            parse_time("2024-02-29T13:30:00Z").unwrap()
        );
        assert_eq!(parse_time("nope"), None);

        let s: AdbSession = serde_json::from_value(json!({
            "id": "1", "status": 1, "controlState": 1, "sshUsername": "adb_1", "password": "x",
            "gateway": { "host": "g", "port": 22, "hostKey": "k" },
            "connectExpiresAt": "2026-11-20T00:10:00Z", "firstConnectedAt": "2026-11-20T00:01:00Z",
            "channelExpiresAt": "2026-11-20T01:00:00Z", "hardExpiresAt": "2026-11-21T00:00:00Z"
        }))
        .unwrap();
        let at = |t: &str| parse_time(t).unwrap();
        assert!(s.ready());
        assert_eq!(
            s.ends_at(),
            Some(at("2026-11-20T01:00:00Z")),
            "channel ends first; connect deadline no longer counts"
        );
        assert!(!s.ending(at("2026-11-20T00:30:00Z")));
        assert!(
            s.ending(at("2026-11-20T00:59:00Z")),
            "renewed shortly before the end"
        );
        assert!(s.over(at("2026-11-20T01:00:00Z")));
        let mut closed = s.clone();
        closed.control_state = 3;
        assert!(closed.over(at("2026-11-20T00:30:00Z")));
        let mut cut = s.clone();
        cut.status = 2;
        assert!(cut.over(at("2026-11-20T00:30:00Z")), "interrupted");
        // The list form has no password / gateway.
        let l: AdbSession = serde_json::from_value(json!({ "id": "2", "status": 0, "controlState": 0, "channelExpiresAt": null, "hardExpiresAt": null })).unwrap();
        assert!(!l.ready() && !l.over(0));
    }

    #[test]
    fn sk_and_forward_parsing() {
        assert!(decode_sk("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").is_ok());
        assert!(decode_sk("short").is_err());
        assert_eq!(
            parse_forward_target("ssh -N -L 0.0.0.0:5555:127.0.0.1:5555 -p 22 adb_100@gw")
                .as_deref(),
            Some("127.0.0.1:5555")
        );
        assert_eq!(
            parse_forward_target("ssh -L5555:10.0.0.3:5555 x@y").as_deref(),
            Some("10.0.0.3:5555")
        );
        assert_eq!(parse_forward_target("ssh x@y"), None);
    }

    #[test]
    fn a_tunnel_the_gateway_dropped_gets_a_new_session_but_not_in_quick_succession() {
        assert_eq!(replacement(None), Replace::Now, "the first time, at once");
        assert_eq!(replacement(Some(Duration::from_secs(300))), Replace::Now);
        assert_eq!(replacement(Some(MIN_BETWEEN_NEW)), Replace::Now);
        assert_eq!(
            replacement(Some(Duration::from_secs(10))),
            Replace::Wait(Duration::from_secs(35)),
            "a gateway that keeps dropping us is not hammered with sessions"
        );
    }

    #[test]
    fn what_ssh_says_tells_a_gateway_that_dropped_us_from_a_tunnel_that_just_ended() {
        assert_eq!(
            ssh_line("Connection to region-qin.izuanke.com closed by remote host."),
            (false, false, true)
        );
        assert_eq!(
            ssh_line("channel 1: open failed: administratively prohibited: connection unavailable"),
            (true, false, false)
        );
        assert_eq!(
            ssh_line("adb_1@region-qin.izuanke.com: Permission denied (password)."),
            (false, true, false)
        );
        // Killed by us, or a keepalive that got no answer: not the gateway's doing.
        assert_eq!(
            ssh_line("Timeout, server region-qin.izuanke.com not responding."),
            (false, false, false)
        );
        assert_eq!(ssh_line("Killed by signal 15."), (false, false, false));
    }
}
