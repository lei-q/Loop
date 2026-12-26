//! Opt-in support channel. The receiver can request only a time range and a
//! subset of locally granted categories. There is no generic RPC or file reader.
pub(crate) mod trace;
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use futures_util::StreamExt;
use loop_core::Store;
use reqwest::{Client, StatusCode};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    net::{Ipv4Addr, SocketAddrV4},
    path::Path,
    sync::Arc,
    time::Duration,
};
use tokio::sync::{Mutex, watch};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

const NAME: &str = "loop-diagnostics.local";
const VERSION: &str = env!("CARGO_PKG_VERSION");
const OS: &str = std::env::consts::OS;
const DAY: i64 = 86400000;
const AREAS: [&str; 8] = [
    "app", "agent", "skill", "tool", "pc", "phone", "model", "plugin",
];
fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
fn nonce() -> String {
    B64.encode(rand::random::<[u8; 24]>())
}
fn valid_address(addr: SocketAddrV4) -> bool {
    ((addr.ip().is_private() || *addr.ip() == Ipv4Addr::LOCALHOST) && addr.port() == 17323)
        || (cfg!(test) && addr.ip().is_loopback())
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Policy {
    modules: Vec<String>,
    detail: bool,
    auto: bool,
    live: bool,
    ai: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    level: Option<String>,
}
impl Policy {
    fn validate(&self) -> Result<()> {
        ensure!(
            !self.modules.is_empty()
                && self.modules.len() <= 8
                && self
                    .modules
                    .iter()
                    .enumerate()
                    .all(|(i, a)| AREAS.contains(&a.as_str()) && !self.modules[..i].contains(a)),
            "请选择有效的诊断范围"
        );
        if let Some(l) = &self.level {
            ensure!(
                self.live
                    && self.detail
                    && self.modules.len() == AREAS.len()
                    && matches!(l.as_str(), "trace" | "deep"),
                "追踪授权无效"
            );
        }
        Ok(())
    }
}
#[derive(Serialize, Deserialize, Clone)]
struct Grant {
    addr: SocketAddrV4,
    ca: String,
    token: String,
    alias: String,
    policy: Policy,
    since: i64,
    expires: i64,
    cursor: i64,
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Job {
    id: String,
    from: i64,
    to: i64,
    modules: Vec<String>,
    detail: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Next {
    capture: Option<trace::Ticket>,
    job: Option<Job>,
    live_until: i64,
}

fn readonly_client() -> reqwest::ClientBuilder {
    Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(9))
        .https_only(true)
}
fn link(g: &Grant) -> Result<Client> {
    ensure!(valid_address(g.addr));
    Ok(readonly_client()
        .tls_certs_only([reqwest::Certificate::from_pem(g.ca.as_bytes())?])
        .resolve(NAME, g.addr.into())
        .build()?)
}
fn url(g: &Grant, path: &str) -> String {
    format!("https://{NAME}:{}/v1/{path}", g.addr.port())
}
async fn limited(mut r: reqwest::Response) -> Result<Vec<u8>> {
    ensure!(
        r.status().is_success(),
        "接收端拒绝请求，请检查配对码或授权期限"
    );
    let mut data = vec![];
    while let Some(chunk) = r.chunk().await? {
        ensure!(data.len() + chunk.len() <= 8192);
        data.extend_from_slice(&chunk)
    }
    Ok(data)
}
fn discover() -> Result<Vec<Value>> {
    let mdns = mdns_sd::ServiceDaemon::new()?;
    let query = mdns.browse("_loopdiag._tcp.local.")?;
    let start = std::time::Instant::now();
    let mut found = Vec::new();
    while start.elapsed() < Duration::from_secs(3) {
        if let Ok(mdns_sd::ServiceEvent::ServiceResolved(info)) =
            query.recv_timeout(Duration::from_millis(180))
        {
            let Some(pin) = info.get_property_val_str("pin") else {
                continue;
            };
            let Some(ip) = info
                .get_property_val_str("ip")
                .and_then(|s| s.parse::<Ipv4Addr>().ok())
            else {
                continue;
            };
            let addr = SocketAddrV4::new(ip, info.get_port());
            if valid_address(addr) && pin.len() == 43 && found.len() < 16 {
                let v = json!({"address":addr,"pin":pin});
                if !found.contains(&v) {
                    found.push(v);
                }
            }
        }
    }
    let _ = mdns.shutdown();
    Ok(found)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PairInput {
    address: String,
    invite: String,
    alias: String,
    days: i64,
    history: i64,
    policy: Policy,
}
async fn enroll(input: PairInput) -> Result<Grant> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let PairInput {
        address,
        invite,
        alias,
        days,
        history,
        policy,
    } = input;
    let addr = address
        .parse::<SocketAddrV4>()
        .context("请填写接收地址和端口")?;
    ensure!(valid_address(addr), "仅支持局域网 IPv4 地址，端口 17323");
    let fields: Vec<_> = invite.trim().split('.').collect();
    ensure!(
        fields.len() == 3 && fields[0] == "LD1" && fields[1].len() == 43 && fields[2].len() == 32,
        "请粘贴完整的一次性配对码"
    );
    ensure!(
        matches!(days, 1 | 7)
            && matches!(history, 0 | 30 | 1440)
            && (1..=32).contains(&alias.trim().chars().count()),
        "请检查设备别名和授权范围"
    );
    policy.validate()?;
    // Fetch only a public certificate. Never attach credentials to this request.
    // Its SHA-256 digest must match the out-of-band invitation before we use it.
    let public = readonly_client()
        .tls_danger_accept_invalid_certs(true)
        .build()?
        .get(format!("https://{addr}/v1/ca"))
        .send()
        .await
        .context("连接失败，请检查接收服务、网络和防火墙")?;
    let ca = limited(public).await?;
    ensure!(
        B64.encode(Sha256::digest(&ca)) == fields[1],
        "接收中心身份与配对码不符"
    );
    let t = now();
    let mut g = Grant {
        addr,
        ca: String::from_utf8(ca)?,
        token: String::new(),
        alias,
        policy,
        since: t - history * 60000,
        expires: t + days * DAY,
        cursor: t,
    };
    let r=link(&g)?.post(url(&g,"pair")).bearer_auth(fields[2]).json(&json!({
        "alias":g.alias,"os":OS,"version":VERSION,"policy":g.policy,"since":g.since,"expires":g.expires
    })).send().await.context("无法验证接收端，请核对时间与配对码")?;
    let v: Value = serde_json::from_slice(&limited(r).await?)?;
    g.token = v["token"]
        .as_str()
        .filter(|t| t.len() == 32)
        .context("配对响应无效")?
        .to_string();
    Ok(g)
}

fn log_events(path: &Path, j: &Job, out: &mut Vec<Value>) -> Result<()> {
    use std::io::{Read, Seek};
    let mut file = std::fs::File::open(path)?;
    let len = file.metadata()?.len();
    file.seek(std::io::SeekFrom::Start(len.saturating_sub(1048576)))?;
    let mut buf = Vec::new();
    file.take(1048576).read_to_end(&mut buf)?;
    let pattern = regex::Regex::new(r"^\[([0-9T:Z.-]+)\s+(WARN|ERROR)\s+([\w:.-]+)\]")?;
    let mut seen = std::collections::HashMap::new();
    for line in String::from_utf8_lossy(&buf).lines().rev() {
        let Some(parts) = pattern.captures(line) else {
            continue;
        };
        let Ok(date) = chrono::DateTime::parse_from_rfc3339(&parts[1]) else {
            continue;
        };
        let at = date.timestamp_millis();
        if at < j.from || at > j.to {
            continue;
        }
        let target = &parts[3];
        let text = line.to_lowercase();
        let area = if target.contains("plugin")
            || target.contains("mcp")
            || text.contains("motionharness")
        {
            "plugin"
        } else if target.contains("model") || target.contains("llm") || text.contains("模型") {
            "model"
        } else if target.contains("agent") {
            "agent"
        } else {
            "app"
        };
        if !j.modules.iter().any(|x| x == area) {
            continue;
        }
        let cause = if text.contains("motionharness") {
            "motion"
        } else if text.contains("timeout") || text.contains("timed out") || text.contains("超时")
        {
            "timeout"
        } else if text.contains("429") {
            "quota"
        } else if text.contains("permission") {
            "permission"
        } else {
            "unknown"
        };
        let warn = &parts[2] == "WARN";
        let seq = seen.entry((at, area, warn, cause)).or_insert(0usize);
        *seq += 1;
        out.push(json!({"at":at,"area":area,"kind":if warn{"warn"}else{"fault"},"state":if warn{"warning"}else{"failed"},"ms":null,"ref":0,"cause":cause,"seq":*seq}));
        if out.len() > 1000 {
            break;
        }
    }
    Ok(())
}
fn report(db: &Connection, log: Option<&Path>, j: &Job, ai: bool) -> Result<(String, usize)> {
    let mut st = db.prepare(include_str!("../../../shared/diagnostic.sql"))?;
    let mut events=st.query_map(params![j.from,j.to,serde_json::to_string(&j.modules)?,j.detail],|r|{
        Ok(json!({"at":r.get::<_,i64>(0)?,"area":r.get::<_,String>(1)?,"kind":r.get::<_,String>(2)?,
            "state":r.get::<_,String>(3)?,"ms":r.get::<_,Option<i64>>(4)?,"ref":r.get::<_,i64>(5)?,
            "cause":r.get::<_,String>(6)?,"seq":r.get::<_,i64>(7)?}))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    let has_log = log.is_some_and(|p| log_events(p, j, &mut events).is_ok());
    events.sort_by_key(|v| std::cmp::Reverse(v["at"].as_i64()));
    let mut body =
        json!({"schema":1,"os":OS,"version":VERSION,"from":j.from,"to":j.to,"modules":j.modules,
        "detail":j.detail,"ai":ai,"log":has_log,"truncated":events.len()>500})
        .to_string();
    for e in events.iter().take(500) {
        body.push('\n');
        body.push_str(&e.to_string());
    }
    Ok((body, events.len().min(500)))
}

struct Session {
    db: Connection,
    grant: Option<Grant>,
    message: String,
    last: i64,
    live: i64,
    tracking: i64,
}
impl Session {
    fn note(&self, note: &str) -> Result<()> {
        self.db
            .execute("INSERT INTO audit VALUES(?1,?2)", params![now(), note])?;
        self.db.execute("DELETE FROM audit WHERE at<?1 OR rowid NOT IN (SELECT rowid FROM audit ORDER BY rowid DESC LIMIT 150)",[now()-7*DAY])?;
        Ok(())
    }
    fn change(&mut self, g: Option<Grant>) -> Result<()> {
        self.db.execute("DELETE FROM local_grant", [])?;
        self.grant = None;
        self.live = 0;
        self.tracking = 0;
        self.last = 0;
        if let Some(grant) = g {
            self.db.execute(
                "INSERT INTO local_grant VALUES(?1)",
                [serde_json::to_string(&grant)?],
            )?;
            self.grant = Some(grant);
        }
        Ok(())
    }
    fn state(&self) -> Result<Value> {
        let mut q = self
            .db
            .prepare("SELECT at,note FROM audit WHERE at>=?1 ORDER BY rowid DESC LIMIT 60")?;
        let audit = q
            .query_map([now() - 7 * DAY], |r| {
                Ok(json!({"at":r.get::<_,i64>(0)?,"note":r.get::<_,String>(1)?}))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let grant=self.grant.as_ref().map(|g|json!({"address":g.addr,"alias":g.alias,"policy":g.policy,"since":g.since,"expires":g.expires}));
        Ok(
            json!({"grant":grant,"audit":audit,"message":self.message,"last":self.last,"live":self.live,"tracking":self.tracking}),
        )
    }
}
#[derive(Clone)]
pub struct Support {
    store: Arc<Store>,
    session: Arc<Mutex<Session>>,
    signal: watch::Sender<u64>,
    actions: Arc<Mutex<()>>,
}
impl Support {
    fn init(store: Arc<Store>, db: Connection) -> Result<Self> {
        db.execute_batch(
            "PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS local_grant(body TEXT);
            CREATE TABLE IF NOT EXISTS audit(at INTEGER,note TEXT);",
        )?;
        let raw: Option<String> = db
            .query_row("SELECT body FROM local_grant LIMIT 1", [], |r| r.get(0))
            .optional()?;
        let grant: Option<Grant> = raw.map(|r| serde_json::from_str(&r)).transpose()?;
        let (signal, _) = watch::channel(0);
        Ok(Self {
            store,
            session: Arc::new(Mutex::new(Session {
                db,
                grant,
                message: String::new(),
                last: 0,
                live: 0,
                tracking: 0,
            })),
            signal,
            actions: Arc::new(Mutex::new(())),
        })
    }
    fn packet(&self, j: &Job, ai: bool) -> Result<(String, usize)> {
        let log = if cfg!(test) || std::env::var_os("LOOP_DB").is_some() {
            None
        } else {
            crate::log_dir().map(|d| d.join("loop.log"))
        };
        report(&self.store.conn(), log.as_deref(), j, ai)
    }
    async fn sync(&self, g: &mut Grant, http: &Client, live_at: &mut i64) -> Result<bool> {
        ensure!(now() < g.expires);
        let mut poll = http.get(url(g, "next"));
        if g.policy.level.is_some()
            && let Some(t) = trace::ticket(&self.store.conn())
        {
            poll = poll.header("x-capture", t.id);
        }
        let res = poll
            .bearer_auth(&g.token)
            .header("x-loop-version", VERSION)
            .send()
            .await?;
        if res.status() == StatusCode::UNAUTHORIZED {
            let mut s = self.session.lock().await;
            if !s.grant.as_ref().is_some_and(|x| x.token == g.token) {
                return Ok(false);
            }
            s.change(None)?;
            trace::reset(&self.store);
            s.note("接收中心已解除配对")?;
            s.message = "配对已失效，请重新配对".into();
            return Ok(false);
        }
        let next: Next = serde_json::from_slice(&limited(res).await?)?;
        let t = now();
        let live = g.policy.live
            && next.live_until > t
            && next.live_until <= t + 660000
            && next.live_until <= g.expires;
        {
            let mut s = self.session.lock().await;
            if live && s.live <= t {
                *live_at = t;
                s.note("接收中心开始限时实时诊断")?;
            }
            s.live = if live { next.live_until } else { 0 };
            s.last = t;
        }
        let tracking = next.capture.as_ref().map_or(0, |x| x.until);
        if g.policy.level.is_some() {
            self.trace_sync(g, http, next.capture).await?;
            let mut s = self.session.lock().await;
            if s.tracking > 0 && tracking == 0 {
                s.note("已停止任务追踪")?
            }
            s.tracking = tracking;
        }
        let mut jobs = Vec::new();
        if let Some(j) = next.job {
            ensure!(
                j.id.len() == 32
                    && j.from >= g.since
                    && j.to <= g.expires
                    && j.to >= j.from
                    && j.to <= t + 60000
                    && j.to - j.from <= DAY
            );
            ensure!(
                !j.modules.is_empty()
                    && j.modules.len() <= 8
                    && j.modules.iter().all(|a| g.policy.modules.contains(a))
                    && (!j.detail || g.policy.detail)
            );
            jobs.push(("manual", j));
        }
        if live && (tracking <= t || t - *live_at >= 3500) {
            let from = (*live_at).max(t - 15000).max(g.since).min(t);
            jobs.push((
                "live",
                Job {
                    id: nonce(),
                    from,
                    to: t,
                    modules: g.policy.modules.clone(),
                    detail: g.policy.detail,
                },
            ));
        }
        if g.policy.auto && t - g.cursor >= 15000 {
            let from = g.cursor.max(t - 6 * DAY).max(g.since);
            jobs.push((
                "auto",
                Job {
                    id: nonce(),
                    from,
                    to: (from + DAY).min(t),
                    modules: g.policy.modules.clone(),
                    detail: false,
                },
            ));
        }
        for (mode, j) in jobs {
            let (body, n) = self.packet(&j, g.policy.ai)?;
            if n != 0 || mode == "manual" {
                ensure!(
                    now() < g.expires
                        && self
                            .session
                            .lock()
                            .await
                            .grant
                            .as_ref()
                            .is_some_and(|x| x.token == g.token)
                );
                let status = http
                    .post(url(g, "push"))
                    .bearer_auth(&g.token)
                    .header("x-mode", mode)
                    .header("x-batch", &j.id)
                    .header("Content-Type", "application/x-ndjson")
                    .body(body)
                    .send()
                    .await?
                    .status();
                ensure!(status == StatusCode::NO_CONTENT);
                let s = self.session.lock().await;
                let label = match mode {
                    "manual" => "手动调取",
                    "auto" => "自动上报",
                    _ => "实时诊断",
                };
                s.note(&format!(
                    "{label} · {} 条 · {} · {} 至 {}",
                    n,
                    j.modules.join(", "),
                    chrono::DateTime::from_timestamp_millis(j.from)
                        .unwrap()
                        .with_timezone(&chrono::Local)
                        .format("%m-%d %H:%M"),
                    chrono::DateTime::from_timestamp_millis(j.to)
                        .unwrap()
                        .with_timezone(&chrono::Local)
                        .format("%H:%M")
                ))?;
            }
            if mode == "live" {
                *live_at = t + 1;
            }
            if mode == "auto" {
                g.cursor = j.to + 1;
                let mut s = self.session.lock().await;
                if let Some(active) = s.grant.as_mut().filter(|x| x.token == g.token) {
                    active.cursor = g.cursor;
                    s.db.execute(
                        "UPDATE local_grant SET body=?1",
                        [serde_json::to_string(&g)?],
                    )?;
                }
            }
        }
        self.session.lock().await.message = "已连接".into();
        Ok(live)
    }
    async fn run(&self, mut g: Grant) -> Result<()> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let http = link(&g)?;
        let mut at = now();
        let mut ws = None;
        loop {
            let live = self.sync(&mut g, &http, &mut at).await?;
            if ws.is_none() {
                ws = tokio::time::timeout(Duration::from_secs(3), notify(&g))
                    .await
                    .ok()
                    .and_then(Result::ok)
            }
            let pause = Duration::from_secs(if self.session.lock().await.tracking > now() {
                1
            } else if live {
                4
            } else {
                15
            });
            if let Some(socket) = ws.as_mut() {
                match tokio::time::timeout(pause, socket.next()).await {
                    Ok(Some(Ok(m))) if m.is_text() => {
                        tokio::time::sleep(Duration::from_millis(300)).await;
                    }
                    Ok(_) => {
                        ws = None;
                        tokio::time::sleep(Duration::from_secs(2)).await;
                    }
                    Err(_) => {}
                }
            } else {
                tokio::time::sleep(pause).await
            }
        }
    }
    async fn worker(self) {
        let mut wake = self.signal.subscribe();
        loop {
            trace::reset(&self.store);
            wake.borrow_and_update();
            let g = self.session.lock().await.grant.clone();
            let Some(g) = g else {
                let _ = wake.changed().await;
                continue;
            };
            if g.expires <= now() {
                let mut s = self.session.lock().await;
                if s.grant.as_ref().is_some_and(|x| x.token == g.token) {
                    let _ = s.change(None);
                    s.message = "授权已到期".into();
                    let _ = s.note("授权已到期，停止发送");
                }
                continue;
            }
            let remaining = Duration::from_millis((g.expires - now()).clamp(1, 7 * DAY) as u64);
            tokio::select! {
                biased;
                _=wake.changed()=>continue,
                _=tokio::time::sleep(remaining)=>continue,
                _=self.run(g.clone())=>{}
            }
            {
                let mut s = self.session.lock().await;
                if !s.grant.as_ref().is_some_and(|x| x.token == g.token) {
                    continue;
                }
                trace::reset(&self.store);
                s.live = 0;
                s.tracking = 0;
                s.message = "连接中断或同步失败，15 秒后重试".into();
            }
            tokio::select! {_=wake.changed()=>{},_=tokio::time::sleep(Duration::from_secs(15))=>{}}
        }
    }
    async fn action(&self, input: Value) -> Result<Value> {
        let op = input["op"].as_str().unwrap_or("");
        if op == "state" {
            return self.session.lock().await.state();
        }
        let _action = self.actions.lock().await;
        match op {
            "discover" => return Ok(json!(tokio::task::spawn_blocking(discover).await??)),
            "pair" => {
                ensure!(self.session.lock().await.grant.is_none(), "请先解除旧授权");
                let g = enroll(serde_json::from_value(input["data"].clone())?).await?;
                let mut s = self.session.lock().await;
                let note = format!("已授权 {} · {}", g.addr, g.alias);
                s.change(Some(g))?;
                s.message = "已配对，正在连接".into();
                self.signal.send_modify(|x| *x += 1);
                s.note(&note)?;
            }
            "revoke" => {
                let mut s = self.session.lock().await;
                let old = s.grant.clone();
                s.change(None)?;
                trace::reset(&self.store);
                s.message = "已解除授权，本机停止发送".into();
                self.signal.send_modify(|x| *x += 1);
                s.note("已解除授权")?;
                if let Some(g) = old {
                    tauri::async_runtime::spawn(async move {
                        if let Ok(http) = link(&g) {
                            let _ = http
                                .post(url(&g, "revoke"))
                                .bearer_auth(g.token)
                                .send()
                                .await;
                        }
                    });
                }
            }
            "export" => {
                let p: Policy = serde_json::from_value(input["policy"].clone())?;
                p.validate()?;
                let to = now();
                let mins = input["minutes"].as_i64().unwrap_or(30);
                ensure!(matches!(mins, 15 | 30 | 60 | 1440));
                let j = Job {
                    id: nonce(),
                    from: to - mins * 60000,
                    to,
                    modules: p.modules,
                    detail: p.detail,
                };
                let (body, n) = self.packet(&j, p.ai)?;
                self.session
                    .lock()
                    .await
                    .note(&format!("生成离线诊断包 · {n} 条"))?;
                return Ok(json!({"body":body,"count":n}));
            }
            _ => bail!("未知诊断操作"),
        }
        self.session.lock().await.state()
    }
}
async fn notify(
    g: &Grant,
) -> Result<
    tokio_tungstenite::WebSocketStream<tokio_rustls::client::TlsStream<tokio::net::TcpStream>>,
> {
    let mut roots = rustls::RootCertStore::empty();
    use rustls::pki_types::{CertificateDer, pem::PemObject};
    roots.add(CertificateDer::from_pem_slice(g.ca.as_bytes())?)?;
    let cfg = rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let conn = tokio_rustls::TlsConnector::from(Arc::new(cfg));
    let stream = conn
        .connect(
            NAME.try_into()?,
            tokio::net::TcpStream::connect(g.addr).await?,
        )
        .await?;
    let mut req = format!("wss://{NAME}:{}/v1/notify", g.addr.port()).into_client_request()?;
    req.headers_mut()
        .insert("authorization", format!("Bearer {}", g.token).parse()?);
    Ok(tokio_tungstenite::client_async(req, stream).await?.0)
}
pub struct Channel(Option<Support>);
pub fn start(store: Arc<Store>, path: &Path) -> Channel {
    let init = || -> Result<Support> {
        let db = Connection::open(path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        }
        Support::init(store, db)
    };
    let support = init().ok();
    if let Some(s) = support.clone() {
        tauri::async_runtime::spawn(s.worker());
    }
    Channel(support)
}
#[tauri::command]
pub async fn loop_diagnostic(
    app: tauri::AppHandle,
    state: tauri::State<'_, Channel>,
    input: Value,
) -> Result<Value, String> {
    let export = input["op"] == "export";
    let result = state
        .0
        .as_ref()
        .ok_or("本机诊断存储不可用")?
        .action(input)
        .await
        .map_err(|e| e.to_string())?;
    if !export {
        return Ok(result);
    }
    use tauri_plugin_dialog::DialogExt;
    let Some(file) = app
        .dialog()
        .file()
        .add_filter("LOOP JSONL", &["jsonl"])
        .set_file_name("loop-diagnostic.jsonl")
        .blocking_save_file()
    else {
        return Ok(json!({"cancelled":true}));
    };
    let path = file.into_path().map_err(|e| e.to_string())?;
    ensure_jsonl(&path)?;
    std::fs::write(path, result["body"].as_str().ok_or("生成诊断包失败")?)
        .map_err(|e| e.to_string())?;
    Ok(json!({"count":result["count"]}))
}
fn ensure_jsonl(path: &Path) -> Result<(), String> {
    if path.extension().and_then(|s| s.to_str()) != Some("jsonl") {
        return Err("请选择 .jsonl 文件".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests;
