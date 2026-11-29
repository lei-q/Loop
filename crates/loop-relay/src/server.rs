//! WebSocket front for the [`Router`]. Auth is a shared token for now (`--token`); the Loop
//! account's JWT replaces it (doc/MOBILE.md §6, P1).

use crate::router::{Alert, AlertPolicy, QUEUE, Router, Session};
use anyhow::{Result, bail};
use futures_util::{SinkExt, StreamExt};
use loop_proto::{Frame, PROTO_VERSION, Peer};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;

/// Tells people that their computer dropped. The relay only decides *when*; how it reaches a phone that
/// is not connected (APNs, 个推 / 极光) is the notifier's job. The push carries no content: the
/// kind and which computer.
pub trait Notifier: Send + Sync {
    fn notify(&self, alert: &Alert);
}

/// For now: write it to the log.
pub struct LogNotifier;
impl Notifier for LogNotifier {
    fn notify(&self, a: &Alert) {
        log::warn!("alert: {} ({}) of account {} is offline since {}; next work at {:?}", a.host.name, a.host.id, a.account, a.since, a.next_task_at);
    }
}

#[derive(Clone)]
pub struct Config {
    pub token: String,
    pub policy: AlertPolicy,
    /// How often to look for computers that are due an alert.
    pub tick: Duration,
    pub notifier: Arc<dyn Notifier>,
}

impl Config {
    pub fn new(token: impl Into<String>) -> Config {
        Config { token: token.into(), policy: AlertPolicy::default(), tick: Duration::from_secs(30), notifier: Arc::new(LogNotifier) }
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Longest a client may stay silent. The relay pings often; any live peer answers.
const IDLE: Duration = Duration::from_secs(60);
const PING_EVERY: Duration = Duration::from_secs(20);
const HELLO_WITHIN: Duration = Duration::from_secs(10);
const MAX_FRAME: usize = 4 * 1024 * 1024;

pub async fn serve(listener: TcpListener, cfg: Config) -> Result<()> {
    let router = Arc::new(Mutex::new(Router::new()));
    // Look for computers that dropped with work about to be missed.
    {
        let (router, cfg) = (router.clone(), cfg.clone());
        tokio::spawn(async move {
            let mut t = tokio::time::interval(cfg.tick);
            loop {
                t.tick().await;
                let due = router.lock().unwrap().due_alerts(now_ms(), &cfg.policy);
                for a in &due {
                    cfg.notifier.notify(a);
                }
            }
        });
    }
    loop {
        let (stream, addr) = listener.accept().await?;
        stream.set_nodelay(true).ok();
        let (router, cfg) = (router.clone(), cfg.clone());
        tokio::spawn(async move {
            if let Err(e) = connection(stream, router, cfg).await {
                log::debug!("{addr}: {e:#}");
            }
        });
    }
}

fn clean(s: &str, max: usize) -> bool {
    !s.is_empty() && s.len() <= max && !s.chars().any(char::is_control)
}

async fn connection(stream: TcpStream, router: Arc<Mutex<Router>>, cfg: Config) -> Result<()> {
    let ws_cfg = WebSocketConfig::default().max_message_size(Some(MAX_FRAME)).max_frame_size(Some(MAX_FRAME));
    let ws = tokio_tungstenite::accept_async_with_config(stream, Some(ws_cfg)).await?;
    let (mut sink, mut stream) = ws.split();

    // The first frame says who this is.
    let first = tokio::time::timeout(HELLO_WITHIN, async {
        while let Some(m) = stream.next().await {
            if let Message::Text(t) = m? {
                return Ok(Some(serde_json::from_str::<Frame>(t.as_str())?));
            }
        }
        anyhow::Ok(None)
    })
    .await;
    let hello = match first {
        Ok(Ok(Some(f))) => f,
        _ => bail!("no hello"),
    };
    let reject = |why: &str| serde_json::to_string(&Frame::error(why)).unwrap();
    let Frame::Hello { v, role, account, id, name, token } = hello else {
        sink.send(Message::text(reject("first frame must be hello"))).await.ok();
        bail!("first frame was not hello");
    };
    if v != PROTO_VERSION {
        sink.send(Message::text(reject(&format!("protocol {v} is not supported (this relay speaks {PROTO_VERSION})")))).await.ok();
        bail!("protocol mismatch");
    }
    if token != cfg.token {
        sink.send(Message::text(reject("bad token"))).await.ok();
        bail!("bad token");
    }
    if !clean(&account, 128) || !clean(&id, 128) || name.len() > 128 || name.chars().any(char::is_control) {
        sink.send(Message::text(reject("bad account, id or name"))).await.ok();
        bail!("bad hello fields");
    }

    let (tx, mut rx) = mpsc::channel::<Frame>(QUEUE);
    let (session, hosts): (Session, Vec<Peer>) = {
        let mut r = router.lock().unwrap();
        let s = r.join(&account, role, Peer { id: id.clone(), name }, tx);
        (s, r.hosts(&account))
    };
    // Queue the welcome behind nothing: it is the first frame this connection gets.
    let welcome = Frame::Welcome { hosts };
    sink.send(Message::text(serde_json::to_string(&welcome)?)).await?;
    log::info!("{:?} {} joined account {}", session.role, session.id, session.account);

    // One task writes (queued frames and pings), this one reads.
    let writer = tokio::spawn(async move {
        let mut ping = tokio::time::interval(PING_EVERY);
        ping.tick().await;
        loop {
            tokio::select! {
                f = rx.recv() => {
                    let Some(f) = f else { break }; // dropped by the router (replaced, or too slow)
                    let closing = matches!(f, Frame::Error { .. });
                    let Ok(text) = serde_json::to_string(&f) else { continue };
                    if sink.send(Message::text(text)).await.is_err() || closing { break; }
                }
                _ = ping.tick() => {
                    if sink.send(Message::Ping(Default::default())).await.is_err() { break; }
                }
            }
        }
        let _ = sink.close().await;
    });

    let result = async {
        loop {
            let m = match tokio::time::timeout(IDLE, stream.next()).await {
                Ok(Some(m)) => m?,
                Ok(None) => break,
                Err(_) => bail!("idle too long"),
            };
            let Message::Text(t) = m else {
                if matches!(m, Message::Close(_)) { break }
                continue;
            };
            let frame: Frame = match serde_json::from_str(t.as_str()) {
                Ok(f) => f,
                Err(e) => {
                    reply_error(&router, &session, format!("bad frame: {e}"));
                    continue;
                }
            };
            let routed = router.lock().unwrap().route(&session, frame);
            if let Err(why) = routed {
                reply_error(&router, &session, why);
            }
        }
        anyhow::Ok(())
    }
    .await;

    router.lock().unwrap().leave(&session, now_ms());
    writer.abort();
    log::info!("{:?} {} left", session.role, session.id);
    result
}

/// Tell the sender its frame was refused. An `Error` also closes the connection: a well-behaved
/// client never sends what the router refuses.
fn reply_error(router: &Arc<Mutex<Router>>, session: &Session, why: String) {
    router.lock().unwrap().tell(session, Frame::error(why));
}
