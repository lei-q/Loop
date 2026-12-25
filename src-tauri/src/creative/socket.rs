//! Feishu long connection (pbbp2, see @larksuiteoapi/node-sdk ws). No public callback URL.
use super::*;
use anyhow::Context;
use futures_util::{SinkExt, StreamExt};
use prost::Message;
use std::collections::HashMap;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    time::{Instant, timeout},
};
use tokio_tungstenite::{WebSocketStream, tungstenite::Message as Ws};

#[derive(Clone, Message)]
struct Header {
    #[prost(string, required, tag = "1")]
    key: String,
    #[prost(string, required, tag = "2")]
    value: String,
}
impl Header {
    fn new(k: &str, v: &str) -> Self {
        Self {
            key: k.into(),
            value: v.into(),
        }
    }
}
#[derive(Clone, Message)]
struct Frame {
    #[prost(uint64, required, tag = "1")]
    seq: u64,
    #[prost(uint64, required, tag = "2")]
    log: u64,
    #[prost(int32, required, tag = "3")]
    service: i32,
    #[prost(int32, required, tag = "4")]
    method: i32,
    #[prost(message, repeated, tag = "5")]
    headers: Vec<Header>,
    #[prost(string, optional, tag = "6")]
    encoding: Option<String>,
    #[prost(string, optional, tag = "7")]
    kind: Option<String>,
    #[prost(bytes = "vec", tag = "8")]
    payload: Vec<u8>,
    #[prost(string, optional, tag = "9")]
    log_new: Option<String>,
}
impl Frame {
    fn get(&self, key: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|h| h.key == key)
            .map(|h| h.value.as_str())
    }
    fn wire(&self) -> Ws {
        Ws::Binary(self.encode_to_vec().into())
    }
}

#[derive(Default)]
struct Parts {
    started: Option<Instant>,
    chunks: Vec<Option<Vec<u8>>>,
}

fn assemble(cache: &mut HashMap<String, Parts>, f: &mut Frame) -> Result<Option<Vec<u8>>> {
    let n: usize = f.get("sum").unwrap_or("1").parse()?;
    let i: usize = f.get("seq").unwrap_or("0").parse()?;
    ensure!(
        i < n && n <= 128 && f.payload.len() <= 2_000_000,
        "invalid fragments"
    );
    if n == 1 {
        return Ok(Some(std::mem::take(&mut f.payload)));
    }
    cache.retain(|_, p| {
        p.started
            .is_some_and(|t| t.elapsed() < Duration::from_secs(60))
    });
    let id = f.get("message_id").context("message_id")?.to_string();
    ensure!(
        cache.len() < 32 || cache.contains_key(&id),
        "too many fragments"
    );
    let p = cache.entry(id.clone()).or_insert_with(|| Parts {
        started: Some(Instant::now()),
        chunks: vec![None; n],
    });
    ensure!(p.chunks.len() == n, "fragment count changed");
    p.chunks[i] = Some(std::mem::take(&mut f.payload));
    ensure!(
        p.chunks.iter().flatten().map(Vec::len).sum::<usize>() <= 2_000_000,
        "event too large"
    );
    if p.chunks.iter().any(Option::is_none) {
        return Ok(None);
    }
    Ok(Some(
        cache
            .remove(&id)
            .unwrap()
            .chunks
            .into_iter()
            .flatten()
            .flatten()
            .collect(),
    ))
}

pub(super) async fn connect(
    inbox: &Inbox,
    client: &reqwest::Client,
    c: &Config,
    cancel: &CancellationToken,
) -> Result<()> {
    let endpoint: Value = client
        .post(format!("{}/callback/ws/endpoint", c.brand.api()))
        .header("locale", "zh")
        .json(&json!({"AppID":c.app,"AppSecret":c.secret}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let data = &endpoint["data"];
    let url = reqwest::Url::parse(data["URL"].as_str().context("endpoint")?)?;
    ensure!(url.scheme() == "wss", "expected wss");
    let service = url
        .query_pairs()
        .find(|(k, _)| k == "service_id")
        .context("service")?
        .1
        .parse()?;
    let interval = data["ClientConfig"]["PingInterval"]
        .as_u64()
        .unwrap_or(90)
        .clamp(5, 300);
    let (ws, _) = timeout(
        Duration::from_secs(20),
        tokio_tungstenite::connect_async(url.as_str()),
    )
    .await??;
    {
        let mut s = inbox.lock();
        if cancel.is_cancelled() {
            return Ok(());
        }
        s.connected = true;
        s.error.clear();
    }
    let mut history = std::pin::pin!(history::sync(inbox, client, cancel));
    let mut live = std::pin::pin!(listen(ws, inbox, cancel, service, interval));
    tokio::select! {
        result=&mut live=>result,
        _=&mut history=>live.await
    }
}

async fn listen<T: AsyncRead + AsyncWrite + Unpin>(
    mut ws: WebSocketStream<T>,
    inbox: &Inbox,
    cancel: &CancellationToken,
    service: i32,
    interval: u64,
) -> Result<()> {
    let mut ping = tokio::time::interval(Duration::from_secs(interval));
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut seen = Instant::now();
    let mut parts = HashMap::new();
    loop {
        let outgoing = tokio::select! {
            _=ping.tick()=>{
                ensure!(seen.elapsed()<Duration::from_secs(interval*2+10),"heartbeat timeout");
                Frame{service,headers:vec![Header::new("type","ping")],..Default::default()}.wire()
            }
            message=ws.next()=>{
                let Some(message)=message else{return Ok(())};
                let data=match message?{Ws::Binary(b)=>b,Ws::Close(_)=>return Ok(()),_=>continue};
                seen=Instant::now();
                let mut f=Frame::decode(data)?;
                if f.method!=1 || f.get("type")!=Some("event"){continue}
                let Some(payload)=assemble(&mut parts,&mut f)? else{continue};
                let started=Instant::now();
                let ok=inbox.event(serde_json::from_slice(&payload)?,cancel).await.is_ok();
                f.payload=if ok{br#"{"code":200}"#.to_vec()}else{br#"{"code":500}"#.to_vec()};
                f.headers.push(Header::new("biz_rt",&started.elapsed().as_millis().to_string()));
                f.wire()
            }
        };
        timeout(Duration::from_secs(12), ws.send(outgoing)).await??;
    }
}

#[cfg(test)]
mod tests;
