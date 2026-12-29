//! Local WebSocket server (127.0.0.1, random port, per-launch token).
//!
//! `/video/<serial>?token=..`  binary frames `[flags u8][pts u64][annexb]`, starts mirroring on demand.
//! `/control?token=..`        JSON messages; each carries a list of target serials, which is
//!                            how "one-to-many" sync control fans a gesture out to many phones.

use crate::scrcpy::{FLAG_CONFIG, FLAG_KEY, SessionManager};
use anyhow::Result;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::broadcast::error::RecvError;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;

pub struct ServerInfo {
    pub port: u16,
    pub token: String,
}

pub async fn start(mgr: Arc<SessionManager>) -> Result<ServerInfo> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    // Debug builds only: a fixed token lets the UI in a plain browser (`/?mock&ws=port:token`)
    // watch real phones, for checking the video path without the app window.
    let token = std::env::var("LOOP_WS_TOKEN")
        .ok()
        .filter(|_| cfg!(debug_assertions))
        .unwrap_or_else(|| format!("{:032x}", rand::random::<u128>()));
    let tok = token.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            stream.set_nodelay(true).ok();
            let mgr = mgr.clone();
            let tok = tok.clone();
            tokio::spawn(async move {
                if let Err(e) = handle(stream, mgr, tok).await {
                    log::debug!("ws connection ended: {e}");
                }
            });
        }
    });
    Ok(ServerInfo { port, token })
}

fn query_param(uri: &str, key: &str) -> Option<String> {
    let q = uri.split_once('?')?.1;
    q.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=')?;
        (k == key).then(|| {
            urlencoding::decode(v)
                .map(|s| s.into_owned())
                .unwrap_or_default()
        })
    })
}

/// 这个闭包的 Err 类型由 tokio_tungstenite 的 `accept_hdr_async` 签名决定，改成 Box 就得包一层
/// 自己再解开的转换，换不来更小的错误路径。
#[allow(clippy::result_large_err)]
async fn handle(
    stream: tokio::net::TcpStream,
    mgr: Arc<SessionManager>,
    token: String,
) -> Result<()> {
    let mut path = String::new();
    let mut preview = false;
    let ws = tokio_tungstenite::accept_hdr_async(stream, |req: &Request, resp: Response| {
        let uri = req.uri().to_string();
        if query_param(&uri, "token").as_deref() != Some(token.as_str()) {
            let mut r = ErrorResponse::new(Some("forbidden".into()));
            *r.status_mut() = StatusCode::FORBIDDEN;
            return Err(r);
        }
        preview = query_param(&uri, "preview").as_deref() == Some("1");
        path = req.uri().path().to_string();
        Ok(resp)
    })
    .await?;

    if let Some(serial) = path.strip_prefix("/video/") {
        let serial = urlencoding::decode(serial)?.into_owned();
        video(ws, mgr, serial, preview).await
    } else if let Some((kind, serial)) = path
        .strip_prefix("/record/")
        .and_then(|p| p.split_once('/'))
    {
        use crate::capture::Source;
        let source = match kind {
            "front" => Source::Front,
            "back" => Source::Back,
            "mic" => Source::Mic,
            _ => return Ok(()),
        };
        crate::capture::serve(ws, mgr, urlencoding::decode(serial)?.into_owned(), source).await
    } else if path == "/control" {
        control_loop(ws, mgr).await
    } else {
        Ok(())
    }
}

type Ws = tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>;

/// A thumbnail can skip inter frames. Returning to full video requires a new
/// keyframe because the decoder no longer has the encoder's reference frames.
struct VideoMode {
    preview: bool,
    wait_key: bool,
    dirty: bool,
}

impl VideoMode {
    fn accepts(&mut self, flags: u8) -> bool {
        if flags & FLAG_CONFIG != 0 {
            self.wait_key = true;
            return true;
        }
        if flags & FLAG_KEY != 0 {
            self.wait_key = false;
            self.dirty = false;
            return true;
        }
        if self.preview {
            self.dirty = true;
            return false;
        }
        !self.wait_key
    }
}

async fn video(ws: Ws, mgr: Arc<SessionManager>, serial: String, preview: bool) -> Result<()> {
    let (mut tx, mut rx) = ws.split();
    let session = match mgr.ensure(&serial).await {
        Ok(s) => s,
        Err(e) => {
            let msg = serde_json::json!({ "type": "error", "message": format!("{e:#}") });
            tx.send(Message::Text(msg.to_string().into())).await.ok();
            return Ok(());
        }
    };
    let meta = serde_json::json!({ "type": "meta", "info": session.info });
    tx.send(Message::Text(meta.to_string().into())).await?;

    let (snapshot, mut packets) = session.subscribe();
    let mut mode = VideoMode {
        preview,
        wait_key: true,
        dirty: false,
    };
    for p in snapshot {
        if mode.accepts(p[0]) {
            tx.send(Message::Binary(p)).await?;
        }
    }
    let mut refresh = tokio::time::interval(std::time::Duration::from_secs(3));
    refresh.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    refresh.tick().await;
    // A fresh keyframe for this viewer (the cached one can be minutes old on a still screen).
    let _ = session.request_keyframe().await;
    loop {
        tokio::select! {
            // The viewer holds the session, so its sender never closes on its own: without this
            // a viewer of a dead session waits forever on a black screen instead of reconnecting
            // (which starts a fresh session).
            _ = session.ended() => break,
            p = packets.recv() => match p {
                Ok(p) => {
                    if mode.accepts(p[0]) {
                        tx.send(Message::Binary(p)).await?;
                    }
                }
                Err(RecvError::Lagged(n)) => {
                    // Viewer too slow: skip ahead to the next keyframe on the client side.
                    log::warn!("viewer of {serial} lagged {n} packets");
                    tx.send(Message::Text(r#"{"type":"lagged"}"#.into())).await?;
                }
                Err(RecvError::Closed) => break,
            },
            // A phone may stop drawing just after a delta frame. Request one
            // final still so its preview does not freeze on an older keyframe.
            _ = refresh.tick() => {
                if mode.wait_key || (mode.preview && mode.dirty) {
                    let _ = session.request_keyframe().await;
                }
            }
            m = rx.next() => match m {
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                Some(Ok(Message::Text(t))) if t.as_str() == "preview" => {
                    mode.preview = true;
                }
                Some(Ok(Message::Text(t))) if t.as_str() == "live" && mode.preview => {
                    mode.preview = false;
                    mode.wait_key = true;
                    let _ = session.request_keyframe().await;
                }
                // The viewer's decoder broke: send a new keyframe.
                Some(Ok(Message::Text(t))) if t.as_str() == "key" => { let _ = session.request_keyframe().await; }
                _ => {}
            },
        }
    }
    tx.send(Message::Text(r#"{"type":"ended"}"#.into()))
        .await
        .ok();
    Ok(())
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
enum ControlMsg {
    /// a: 0 down / 1 up / 2 move; x, y normalised 0..1
    Touch {
        targets: Vec<String>,
        a: u8,
        x: f32,
        y: f32,
    },
    Scroll {
        targets: Vec<String>,
        x: f32,
        y: f32,
        dx: f32,
        dy: f32,
    },
    Key {
        targets: Vec<String>,
        code: i32,
        a: Option<u8>,
    },
    Back {
        targets: Vec<String>,
    },
    Text {
        targets: Vec<String>,
        text: String,
    },
}

async fn control_loop(mut ws: Ws, mgr: Arc<SessionManager>) -> Result<()> {
    while let Some(msg) = ws.next().await {
        let text = match msg? {
            Message::Text(t) => t,
            Message::Close(_) => break,
            _ => continue,
        };
        let Ok(cm) = serde_json::from_str::<ControlMsg>(&text) else {
            log::warn!("bad control message: {text}");
            continue;
        };
        let targets = match &cm {
            ControlMsg::Touch { targets, .. }
            | ControlMsg::Scroll { targets, .. }
            | ControlMsg::Key { targets, .. }
            | ControlMsg::Back { targets }
            | ControlMsg::Text { targets, .. } => targets.clone(),
        };
        for serial in targets {
            // Control only goes to already-mirrored devices; never block input on a cold start.
            let Some(s) = mgr.get(&serial) else { continue };
            let r = match &cm {
                ControlMsg::Touch { a, x, y, .. } => s.touch(*a, *x, *y).await,
                ControlMsg::Scroll { x, y, dx, dy, .. } => s.scroll(*x, *y, *dx, *dy).await,
                ControlMsg::Key { code, a, .. } => s.key(*a, *code).await,
                ControlMsg::Back { .. } => s.back().await,
                ControlMsg::Text { text, .. } => s.paste_text(text).await,
            };
            if let Err(e) = r {
                log::warn!("control to {serial} failed: {e}");
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thumbnails_drop_deltas_and_live_resumes_on_a_keyframe() {
        let mut mode = VideoMode {
            preview: true,
            wait_key: true,
            dirty: false,
        };
        assert!(mode.accepts(FLAG_CONFIG));
        assert!(mode.accepts(FLAG_KEY));
        for _ in 0..60 {
            assert!(!mode.accepts(0));
        }
        assert!(mode.dirty);
        assert!(mode.accepts(FLAG_KEY));
        assert!(!mode.dirty);
        mode.preview = false;
        mode.wait_key = true;
        assert!(!mode.accepts(0));
        assert!(mode.accepts(FLAG_KEY));
        assert!(mode.accepts(0));
        assert!(mode.accepts(FLAG_CONFIG));
        assert!(!mode.accepts(0));
    }
}
