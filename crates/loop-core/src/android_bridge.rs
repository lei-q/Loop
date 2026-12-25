//! One request per loopback connection. Only the desktop owns the device and execution lease.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    net::{Ipv4Addr, SocketAddrV4},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};

pub fn endpoint() -> Result<(SocketAddrV4, String)> {
    let token = std::env::var("LOOP_ANDROID_TOKEN")
        .ok()
        .filter(|s| s.len() >= 32 && s.len() <= 128 && s.bytes().all(|b| b.is_ascii_graphic()))
        .context("请为桌面与 loopd 配置相同的 LOOP_ANDROID_TOKEN（至少 32 个字符）")?;
    let port = std::env::var("LOOP_ANDROID_PORT")
        .unwrap_or_else(|_| "18791".into())
        .parse::<u16>()?;
    ensure!(port > 0, "无效的本地设备端口");
    Ok((SocketAddrV4::new(Ipv4Addr::LOCALHOST, port), token))
}

async fn write(stream: &mut TcpStream, value: Value) -> Result<()> {
    let data = serde_json::to_vec(&value)?;
    ensure!(data.len() <= 2 * 1024 * 1024, "设备响应过大");
    stream.write_u32(data.len() as u32).await?;
    stream.write_all(&data).await?;
    Ok(())
}

async fn read(stream: &mut TcpStream, max: usize) -> Result<Value> {
    let length = stream.read_u32().await? as usize;
    ensure!(length > 0 && length <= max, "设备消息过长");
    let mut data = vec![0; length];
    stream.read_exact(&mut data).await?;
    Ok(serde_json::from_slice(&data)?)
}

pub async fn request(args: Value) -> Result<Value> {
    let (address, token) = endpoint()?;
    timeout(Duration::from_secs(85), async {
        let mut stream = TcpStream::connect(address)
            .await
            .context("请先启动已开启外部设备工具的 Loop 桌面")?;
        write(&mut stream, json!({"token":token,"args":args})).await?;
        let response = read(&mut stream, 2 * 1024 * 1024)
            .await
            .context("未收到回执，请先核对设备，避免重复操作")?;
        if let Some(error) = response["error"].as_str() {
            anyhow::bail!("{error}");
        }
        response.get("result").cloned().context("缺少设备回执")
    })
    .await
    .context("设备回执超时，请先核对手机")?
}

pub async fn serve_one<F, Fut>(mut stream: TcpStream, token: &str, handle: F) -> Result<()>
where
    F: FnOnce(Value) -> Fut,
    Fut: std::future::Future<Output = Result<Value>>,
{
    let req = timeout(Duration::from_secs(3), read(&mut stream, 16 * 1024)).await??;
    ensure!(req["token"].as_str() == Some(token), "没有设备访问权限");
    let mut byte = [0u8; 1];
    let response = tokio::select! {
        biased;
        _=stream.read(&mut byte)=>return Ok(()),
        result=handle(req["args"].clone())=>match result {
            Ok(value)=>json!({"result":value}),Err(e)=>json!({"error":e.to_string()}),
        }
    };
    timeout(Duration::from_secs(5), write(&mut stream, response)).await??;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn only_clients_with_the_configured_token_can_dispatch() -> Result<()> {
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        for token in ["wrong", "correct"] {
            let mut client = TcpStream::connect(listener.local_addr()?).await?;
            let (server, _) = listener.accept().await?;
            write(
                &mut client,
                json!({"token":token,"args":{"tool":"devices"}}),
            )
            .await?;
            let mut calls = 0;
            let reply = serve_one(server, "correct", |args| {
                calls += 1;
                async move { Ok(args) }
            })
            .await;
            if token == "wrong" {
                assert!(reply.is_err());
                assert_eq!(calls, 0);
            } else {
                reply?;
                assert_eq!(calls, 1);
                assert_eq!(read(&mut client, 1024).await?["result"]["tool"], "devices");
            }
        }
        Ok(())
    }
}
