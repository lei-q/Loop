//! What the runtime asks of the model side. The real implementation talks JSON-RPC to the
//! TypeScript `loop-agent` process (see [`crate::agent::sidecar`]); tests use a stub.

use crate::phone::BoxFut;
use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, oneshot};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocateRequest {
    /// What to find, in plain words (the step's `intent`).
    pub intent: String,
    /// Compact UI tree text (`[idx] Class #id "text" (x,y) click`).
    pub tree: String,
    /// PNG screenshot, base64. Optional: tree-only locate is much cheaper.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot_b64: Option<String>,
    pub screen_w: u32,
    pub screen_h: u32,
    pub account_id: Option<String>,
    pub run_id: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocateResult {
    /// Index into the UI tree, when the target is a tree node.
    pub node: Option<usize>,
    /// Screen coordinates, when the model only had pixels.
    pub x: Option<i32>,
    pub y: Option<i32>,
    #[serde(default)]
    pub found: bool,
    #[serde(default)]
    pub confidence: f64,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub cost_cny: f64,
}

pub trait Agent: Send + Sync {
    fn locate<'a>(&'a self, req: &'a LocateRequest) -> BoxFut<'a, Result<LocateResult>>;
}

/// No model configured: the fallback reports "not found" and the step fails normally.
pub struct NoAgent;

impl<T: Agent + ?Sized> Agent for &T {
    fn locate<'a>(&'a self, req: &'a LocateRequest) -> BoxFut<'a, Result<LocateResult>> {
        (**self).locate(req)
    }
}

impl Agent for NoAgent {
    fn locate<'a>(&'a self, _req: &'a LocateRequest) -> BoxFut<'a, Result<LocateResult>> {
        Box::pin(async { Ok(LocateResult { node: None, x: None, y: None, found: false, confidence: 0.0, reason: "no model configured".into(), cost_cny: 0.0 }) })
    }
}

pub mod sidecar {
    //! JSON-RPC 2.0 over stdio to the `loop-agent` process (one JSON object per line).
    use super::*;
    use std::collections::HashMap;

    type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<serde_json::Value>>>>>;

    pub struct Sidecar {
        stdin: Mutex<ChildStdin>,
        pending: Pending,
        next: AtomicU64,
        _child: Child,
    }

    impl Sidecar {
        /// `program` + `args`, e.g. `bun agent/src/main.ts` in development or the compiled binary.
        pub async fn spawn(program: PathBuf, args: Vec<String>, envs: Vec<(String, String)>) -> Result<Arc<Sidecar>> {
            let mut child = Command::new(&program)
                .args(&args)
                .envs(envs)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::inherit())
                .kill_on_drop(true)
                .spawn()
                .with_context(|| format!("spawn agent {}", program.display()))?;
            let stdin = child.stdin.take().context("agent stdin")?;
            let stdout = child.stdout.take().context("agent stdout")?;
            let pending: Pending = Arc::default();
            let p = pending.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let Ok(msg) = serde_json::from_str::<serde_json::Value>(&line) else {
                        log::warn!("agent: non-json line: {line}");
                        continue;
                    };
                    let Some(id) = msg.get("id").and_then(|v| v.as_u64()) else { continue };
                    let res = match msg.get("error") {
                        Some(e) => Err(anyhow!("agent error: {}", e.get("message").and_then(|m| m.as_str()).unwrap_or("?"))),
                        None => Ok(msg.get("result").cloned().unwrap_or(serde_json::Value::Null)),
                    };
                    if let Some(tx) = p.lock().await.remove(&id) {
                        let _ = tx.send(res);
                    }
                }
                // Process ended: fail everything still waiting.
                for (_, tx) in p.lock().await.drain() {
                    let _ = tx.send(Err(anyhow!("agent process exited")));
                }
            });
            Ok(Arc::new(Sidecar { stdin: Mutex::new(stdin), pending, next: AtomicU64::new(1), _child: child }))
        }

        pub async fn call(&self, method: &str, params: serde_json::Value) -> Result<serde_json::Value> {
            let id = self.next.fetch_add(1, Ordering::SeqCst);
            let (tx, rx) = oneshot::channel();
            self.pending.lock().await.insert(id, tx);
            let msg = serde_json::json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
            {
                let mut w = self.stdin.lock().await;
                w.write_all(format!("{msg}\n").as_bytes()).await?;
                w.flush().await?;
            }
            match tokio::time::timeout(std::time::Duration::from_secs(90), rx).await {
                Ok(Ok(r)) => r,
                Ok(Err(_)) => bail!("agent dropped request {method}"),
                Err(_) => {
                    self.pending.lock().await.remove(&id);
                    bail!("agent timed out on {method}")
                }
            }
        }
    }

    impl Agent for Sidecar {
        fn locate<'a>(&'a self, req: &'a LocateRequest) -> BoxFut<'a, Result<LocateResult>> {
            Box::pin(async move {
                let v = self.call("locate", serde_json::to_value(req)?).await?;
                Ok(serde_json::from_value(v).context("bad locate result")?)
            })
        }
    }

    impl Agent for Arc<Sidecar> {
        fn locate<'a>(&'a self, req: &'a LocateRequest) -> BoxFut<'a, Result<LocateResult>> {
            (**self).locate(req)
        }
    }
}
