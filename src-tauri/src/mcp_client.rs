//! Serialized stdio MCP requests. Never replay a call after losing its response.
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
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
    output: Lines<BufReader<ChildStdout>>,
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
            output: BufReader::new(child.stdout.take().unwrap()).lines(),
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
            let line = self.output.next_line().await?.context("MCP 服务已退出")?;
            let msg: Value = serde_json::from_str(&line)?;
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
