use anyhow::{Result, ensure};
use serde_json::json;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

pub async fn fixture_model() -> Result<String> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let base = format!("http://{}/v1", listener.local_addr()?);
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut reader = BufReader::new(&mut socket);
                let mut line = String::new();
                let mut len = 0;
                loop {
                    line.clear();
                    if reader.read_line(&mut line).await? == 0 {
                        return Ok::<_, anyhow::Error>(());
                    }
                    if line.trim().is_empty() {
                        break;
                    }
                    if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = value.trim().parse()?;
                    }
                }
                ensure!(len < 2_000_000, "测试请求超限");
                let mut bytes = vec![0; len];
                reader.read_exact(&mut bytes).await?;
                let body: serde_json::Value = serde_json::from_slice(&bytes)?;
                let message = json!({"role":"assistant","content":"LOOP 已连接"});
                if body["stream"] != true {
                    let response=json!({"id":"fixture","model":"loop-test","object":"chat.completion","choices":[{"index":0,"message":message,"finish_reason":"stop"}]}).to_string();
                    socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{response}").as_bytes()).await?;
                    return Ok(());
                }
                socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n").await?;
                for content in ["LOOP ", "已连接", ""] {
                    let done = content.is_empty().then_some("stop");
                    let chunk = json!({"id":"fixture","model":"loop-test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":content},"finish_reason":done}]});
                    socket
                        .write_all(format!("data: {chunk}\n\n").as_bytes())
                        .await?;
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
                socket.write_all(b"data: [DONE]\n\n").await?;
                Ok(())
            });
        }
    });
    Ok(base)
}
