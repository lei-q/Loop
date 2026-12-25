//! Serialized stdio MCP requests. Never replay a call after losing its response.
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::Mutex,
    time::timeout,
};

#[derive(Debug)]
pub struct TransportLost;
impl std::fmt::Display for TransportLost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("MCP 连接中断，结果待核实")
    }
}
impl std::error::Error for TransportLost {}

struct Connection {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    next: u64,
}
impl Connection {
    async fn open(mut command: Command) -> Result<Self> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        let mut conn = Self {
            input: child.stdin.take().unwrap(),
            output: BufReader::new(child.stdout.take().unwrap()),
            child,
            next: 0,
        };
        conn.request("initialize",json!({"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"Loop","version":env!("CARGO_PKG_VERSION")}})).await?;
        conn.send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}))
            .await?;
        Ok(conn)
    }
    async fn send(&mut self, v: Value) -> Result<()> {
        let mut line = serde_json::to_vec(&v)?;
        line.push(b'\n');
        self.input.write_all(&line).await?;
        Ok(())
    }
    async fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        self.next += 1;
        self.send(json!({"jsonrpc":"2.0","id":self.next,"method":method,"params":params}))
            .await?;
        loop {
            let msg = read_response(&mut self.output).await?;
            if msg["id"] != self.next {
                continue;
            }
            if let Some(err) = msg.get("error") {
                bail!("MCP: {err}");
            }
            return msg.get("result").cloned().context("缺少 MCP 返回值");
        }
    }
}

async fn read_response(output: &mut (impl AsyncBufReadExt + Unpin)) -> Result<Value> {
    let mut line = Vec::new();
    loop {
        line.clear();
        ensure!(
            output.read_until(b'\n', &mut line).await? > 0,
            "MCP 服务已退出"
        );
        // Previously installed Windows plugins inherit stdout in taskkill.exe.
        // Its localized PID messages may not even be UTF-8. Never retry a call.
        let bytes = line.trim_ascii();
        if cfg!(windows)
            && !bytes.starts_with(b"{")
            && bytes
                .windows(5)
                .any(|w| &w[..4] == b"PID " && w[4].is_ascii_digit())
        {
            continue;
        }
        return Ok(serde_json::from_slice(bytes)?);
    }
}

#[cfg(windows)]
#[tokio::test]
async fn legacy_taskkill_output_does_not_lose_the_next_receipt() {
    let mut input = &b"\xb3\xc9\xb9\xa6: PID 1234\r\nSUCCESS: Terminated PID 42\r\n{\"id\":3,\"result\":\"PID 45\"}\n"[..];
    let msg = read_response(&mut input).await.unwrap();
    assert_eq!(msg, json!({"id":3,"result":"PID 45"}));
    assert!(read_response(&mut input).await.is_err());
    assert!(read_response(&mut &b"{broken PID 12\n"[..]).await.is_err());
}
pub struct Client(Mutex<Option<Connection>>);
impl Client {
    pub const fn new() -> Self {
        Self(Mutex::const_new(None))
    }
    pub async fn close(&self) -> Result<()> {
        if let Some(mut conn) = self.0.lock().await.take() {
            drop(conn.input);
            timeout(Duration::from_secs(12), conn.child.wait())
                .await
                .context("插件退出超时")??;
        }
        Ok(())
    }
    pub async fn call(&self, command: Command, tool: &str, arguments: Value) -> Result<Value> {
        let mut slot = self.0.lock().await;
        let response = timeout(Duration::from_secs(20), async {
            if let Some(conn) = slot.as_mut()
                && conn.child.try_wait()?.is_some()
            {
                *slot = None;
            }
            if slot.is_none() {
                *slot = Some(Connection::open(command).await?);
            }
            slot.as_mut()
                .unwrap()
                .request("tools/call", json!({"name":tool,"arguments":arguments}))
                .await
        })
        .await
        .context("MCP 请求超时")
        .and_then(|r| r);
        let result = match response {
            Ok(r) => r,
            Err(e) => {
                *slot = None;
                return Err(e.context(TransportLost));
            }
        };
        let text = result["content"][0]["text"]
            .as_str()
            .unwrap_or("MCP 调用失败");
        ensure!(result["isError"] != true, "{text}");
        Ok(result
            .get("structuredContent")
            .cloned()
            .unwrap_or_else(|| json!(text)))
    }
}
