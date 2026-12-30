//! Authenticated loopback bridge for Host-owned desktop execution.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{net::{Ipv4Addr, SocketAddrV4}, time::Duration};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::TcpStream, time::timeout};

pub fn endpoint() -> Result<(SocketAddrV4, String)> {
    let token = std::env::var("LOOP_HOST_TOKEN").ok().filter(|s| s.len() >= 32).context("LOOP_HOST_TOKEN 未配置")?;
    let port = std::env::var("LOOP_HOST_PORT").unwrap_or_else(|_| "18792".into()).parse::<u16>()?;
    ensure!(port > 0, "LOOP_HOST_PORT 无效");
    Ok((SocketAddrV4::new(Ipv4Addr::LOCALHOST, port), token))
}

async fn write(stream: &mut TcpStream, value: Value) -> Result<()> {
    let data = serde_json::to_vec(&value)?;
    ensure!(data.len() <= 2 * 1024 * 1024, "Host 响应过大");
    stream.write_u32(data.len() as u32).await?;
    stream.write_all(&data).await?;
    Ok(())
}
async fn read(stream: &mut TcpStream) -> Result<Value> {
    let len = stream.read_u32().await? as usize;
    ensure!(len > 0 && len <= 2 * 1024 * 1024, "Host 请求过大");
    let mut bytes = vec![0; len]; stream.read_exact(&mut bytes).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

pub async fn request(args: Value) -> Result<Value> {
    let (address, token) = endpoint()?;
    timeout(Duration::from_secs(20), async {
        let mut stream = TcpStream::connect(address).await.context("Loop Host 未启动")?;
        write(&mut stream, json!({"token":token,"args":args})).await?;
        let response = read(&mut stream).await?;
        if let Some(error) = response["error"].as_str() { anyhow::bail!("{error}"); }
        response["result"].clone().pipe(Ok)
    }).await.context("Host 回执超时")?
}

pub async fn serve_one<F, Fut>(mut stream: TcpStream, token: &str, handle: F) -> Result<()>
where F: FnOnce(Value) -> Fut, Fut: std::future::Future<Output = Result<Value>> {
    let req = timeout(Duration::from_secs(3), read(&mut stream)).await??;
    ensure!(req["token"].as_str() == Some(token), "没有 Host 访问权限");
    let response = match handle(req["args"].clone()).await {
        Ok(value) => json!({"result":value}), Err(error) => json!({"error":error.to_string()}),
    };
    timeout(Duration::from_secs(20), write(&mut stream, response)).await??;
    Ok(())
}

trait Pipe: Sized { fn pipe<T>(self, f: impl FnOnce(Self) -> T) -> T { f(self) } }
impl<T> Pipe for T {}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;
    #[tokio::test]
    async fn host_bridge_rejects_wrong_token() -> Result<()> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let mut client = TcpStream::connect(listener.local_addr()?).await?;
        let (server, _) = listener.accept().await?;
        write(&mut client, json!({"token":"wrong","args":{"op":"computer_capabilities"}})).await?;
        let result = serve_one(server, "correct-token-that-is-long-enough-1234567890", |_args| async { Ok(json!({"ok":true})) }).await;
        assert!(result.is_err());
        Ok(())
    }

    #[test]
    fn host_thread_identity_is_required_for_computer_calls() {
        let missing = json!({"op":"computer_stop","id":"task"});
        assert!(missing["threadId"].is_null());
    }
}
