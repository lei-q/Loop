//! A small client for the relay: connect, say hello, then send and receive frames. The host's
//! relay link, the phone app's Rust side and the `loop-relay call` command all use it.

use crate::{Frame, PROTO_VERSION, Peer, Role};
use anyhow::{Context, Result, bail};
use futures_util::{SinkExt, StreamExt};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

/// The relay pings every 20 s; a minute of silence means the connection is gone.
const IDLE: Duration = Duration::from_secs(60);

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub struct Hello {
    pub role: Role,
    pub account: String,
    pub id: String,
    pub name: String,
    pub token: String,
}

pub struct Link {
    ws: Ws,
}

impl Link {
    /// Connect to `url` (`ws://host:port`), send `Hello` and wait for `Welcome`. Returns the hosts
    /// online (for a device).
    pub async fn connect(url: &str, hello: Hello) -> Result<(Link, Vec<Peer>)> {
        let (ws, _) = tokio::time::timeout(Duration::from_secs(10), tokio_tungstenite::connect_async(url))
            .await
            .context("connecting to the relay timed out")?
            .with_context(|| format!("cannot reach the relay at {url}"))?;
        let mut link = Link { ws };
        link.send(&Frame::Hello { v: PROTO_VERSION, role: hello.role, account: hello.account, id: hello.id, name: hello.name, token: hello.token }).await?;
        match tokio::time::timeout(Duration::from_secs(10), link.recv()).await.context("the relay did not answer hello")?? {
            Some(Frame::Welcome { hosts }) => Ok((link, hosts)),
            Some(Frame::Error { message }) => bail!("the relay refused: {message}"),
            other => bail!("unexpected answer to hello: {other:?}"),
        }
    }

    pub async fn send(&mut self, f: &Frame) -> Result<()> {
        self.ws.send(Message::text(serde_json::to_string(f)?)).await?;
        Ok(())
    }

    /// The next frame; `None` = the relay closed the connection. Pings are answered for you.
    /// Errors if nothing at all (not even a ping) arrives for `IDLE`: the connection is dead even
    /// though nobody told us.
    pub async fn recv(&mut self) -> Result<Option<Frame>> {
        loop {
            let Some(m) = tokio::time::timeout(IDLE, self.ws.next()).await.map_err(|_| anyhow::anyhow!("the relay went silent"))? else { break };
            match m? {
                Message::Text(t) => return Ok(Some(serde_json::from_str(t.as_str()).context("a frame the relay sent does not parse")?)),
                Message::Close(_) => return Ok(None),
                _ => {} // ping / pong / binary: tungstenite answers pings while we read
            }
        }
        Ok(None)
    }
}

