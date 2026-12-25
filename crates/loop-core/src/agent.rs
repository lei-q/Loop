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
    /// Screenshot for the model, base64, downscaled (see [`model_image`]). Optional:
    /// tree-only locate is much cheaper.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot_b64: Option<String>,
    /// MIME type of `screenshot_b64`, e.g. `image/jpeg`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot_mime: Option<String>,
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
    /// Model that answered, for the ledger.
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub usage: Option<Usage>,
}

/// A step is stuck: ask the model why, and for one action that gets past it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TriageRequest {
    /// What the step is trying to do (its intent).
    pub goal: String,
    /// What the step waits for, in selector words.
    pub expect: String,
    pub app: String,
    pub foreground: Option<String>,
    pub tree: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot_b64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot_mime: Option<String>,
    pub screen_w: u32,
    pub screen_h: u32,
    pub account_id: Option<String>,
    pub run_id: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TriageResult {
    /// popup / wrong_page / on_target / loading / human_only / unknown
    #[serde(default)]
    pub state: String,
    /// tap / back / wait / none
    #[serde(default)]
    pub action: String,
    pub node: Option<usize>,
    pub x: Option<i32>,
    pub y: Option<i32>,
    #[serde(default)]
    pub confidence: f64,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub cost_cny: f64,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub usage: Option<Usage>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    #[serde(default)]
    pub input_tokens: Option<i64>,
    #[serde(default)]
    pub output_tokens: Option<i64>,
    #[serde(default)]
    pub cached_tokens: Option<i64>,
}

/// Long side of images sent to models. Phone screenshots are 1080–1440 px wide and 1–3 MB as
/// PNG; providers time out downloading them and bill by pixels. 1280 px keeps text readable.
pub const MODEL_IMAGE_LONG_SIDE: u32 = 1280;

/// Downscale a PNG screenshot to a JPEG for a model. Returns (jpeg bytes, scale) where
/// `scale` maps model pixel coordinates back to the device (device = model × scale).
pub fn model_image(png: &[u8]) -> Result<(Vec<u8>, f64)> {
    let img = image::load_from_memory_with_format(png, image::ImageFormat::Png)
        .context("decode screenshot")?;
    let (w, h) = (img.width(), img.height());
    let long = w.max(h);
    let (img, scale) = if long > MODEL_IMAGE_LONG_SIDE {
        let s = MODEL_IMAGE_LONG_SIDE as f64 / long as f64;
        let nw = ((w as f64) * s).round().max(1.0) as u32;
        let nh = ((h as f64) * s).round().max(1.0) as u32;
        (
            img.resize_exact(nw, nh, image::imageops::FilterType::Triangle),
            long as f64 / MODEL_IMAGE_LONG_SIDE as f64,
        )
    } else {
        (img, 1.0)
    };
    let mut out = Vec::new();
    let rgb = img.to_rgb8();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 80)
        .encode_image(&rgb)
        .context("encode jpeg")?;
    Ok((out, scale))
}

/// Like [`model_image`] for any image format the decoder knows (PNG / JPEG).
pub fn model_image_any(bytes: &[u8]) -> Result<Vec<u8>> {
    let img = image::load_from_memory(bytes).context("decode image")?;
    let mut png = Vec::new();
    img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)?;
    Ok(model_image(&png)?.0)
}

/// A made-up screen for 设置 → 看屏幕 → 测试: a bottom tab bar where the model must pick
/// 「我」. Returns the request (UI tree + a small screenshot) and the node it should answer.
pub fn vision_probe() -> Result<(LocateRequest, usize)> {
    let (w, h) = (540u32, 960u32);
    let tabs = ["首页", "发现", "+", "消息", "我"];
    let mut xml = format!(
        r#"<hierarchy rotation="0"><node class="android.widget.FrameLayout" package="com.example" bounds="[0,0][{w},{h}]"><node class="android.widget.TextView" package="com.example" text="周末去哪儿" bounds="[20,120][520,180]"/>"#
    );
    let tab_w = w / tabs.len() as u32;
    for (i, t) in tabs.iter().enumerate() {
        let l = i as u32 * tab_w;
        xml.push_str(&format!(r#"<node class="android.widget.TextView" package="com.example" text="{t}" clickable="true" bounds="[{l},{}][{},{h}]"/>"#, h - 80, l + tab_w));
    }
    xml.push_str("</node></hierarchy>");
    let tree = loop_device::uitree::UiTree::parse(&xml)?;
    let want = tree
        .nodes
        .iter()
        .find(|n| n.text == "我")
        .map(|n| n.idx)
        .context("probe tree")?;
    // Screenshot: white page, grey tab bar, one darker block per tab.
    let mut img = image::RgbImage::from_pixel(w, h, image::Rgb([250, 250, 250]));
    for (x, y, px) in img.enumerate_pixels_mut() {
        if y >= h - 80 {
            let i = x / tab_w;
            let inner = x % tab_w > 20 && x % tab_w < tab_w - 20 && y > h - 60 && y < h - 20;
            *px = if inner {
                image::Rgb([90 + 30 * i as u8, 90, 90])
            } else {
                image::Rgb([225, 225, 225])
            };
        }
    }
    let mut png = Vec::new();
    image::DynamicImage::ImageRgb8(img)
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)?;
    let (jpg, _) = model_image(&png)?;
    use base64::Engine as _;
    let req = LocateRequest {
        intent: "底部导航最右边的「我」".into(),
        tree: tree.to_lines(),
        screenshot_b64: Some(base64::engine::general_purpose::STANDARD.encode(jpg)),
        screenshot_mime: Some("image/jpeg".into()),
        screen_w: w,
        screen_h: h,
        account_id: None,
        run_id: "settings-test".into(),
    };
    Ok((req, want))
}

pub trait Agent: Send + Sync {
    fn locate<'a>(&'a self, req: &'a LocateRequest) -> BoxFut<'a, Result<LocateResult>>;
    /// Any other capability (`reply`, `caption`, ...): JSON in, JSON out.
    fn call<'a>(
        &'a self,
        method: &'a str,
        _params: serde_json::Value,
    ) -> BoxFut<'a, Result<serde_json::Value>> {
        Box::pin(async move {
            Err(anyhow!(
                "model capability `{method}` is not available (agent wrapper does not forward it)"
            ))
        })
    }
    /// Why is this step stuck, and what to do (see [`TriageRequest`]). Goes through `call`.
    fn triage<'a>(&'a self, req: &'a TriageRequest) -> BoxFut<'a, Result<TriageResult>> {
        Box::pin(async move {
            let v = self.call("triage", serde_json::to_value(req)?).await?;
            serde_json::from_value(v).context("bad triage result")
        })
    }
}

/// No model configured: the fallback reports "not found" and the step fails normally.
pub struct NoAgent;

impl<T: Agent + ?Sized> Agent for &T {
    fn locate<'a>(&'a self, req: &'a LocateRequest) -> BoxFut<'a, Result<LocateResult>> {
        (**self).locate(req)
    }
    fn call<'a>(
        &'a self,
        method: &'a str,
        params: serde_json::Value,
    ) -> BoxFut<'a, Result<serde_json::Value>> {
        (**self).call(method, params)
    }
}

impl<T: Agent + ?Sized> Agent for Box<T> {
    fn locate<'a>(&'a self, req: &'a LocateRequest) -> BoxFut<'a, Result<LocateResult>> {
        (**self).locate(req)
    }
    fn call<'a>(
        &'a self,
        method: &'a str,
        params: serde_json::Value,
    ) -> BoxFut<'a, Result<serde_json::Value>> {
        (**self).call(method, params)
    }
}

impl Agent for NoAgent {
    fn locate<'a>(&'a self, _req: &'a LocateRequest) -> BoxFut<'a, Result<LocateResult>> {
        Box::pin(async {
            Ok(LocateResult {
                node: None,
                x: None,
                y: None,
                found: false,
                confidence: 0.0,
                reason: "no model configured".into(),
                cost_cny: 0.0,
                model: None,
                usage: None,
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vision_probe_is_answerable() {
        let (req, want) = vision_probe().unwrap();
        assert!(
            req.tree.contains(&format!("[{want}]")) && req.tree.contains("\"我\""),
            "{}",
            req.tree
        );
        assert!(req.screenshot_b64.as_deref().is_some_and(|b| b.len() > 100));
    }

    #[test]
    fn downscales_png_to_jpeg_and_reports_scale() {
        let img = image::RgbImage::from_pixel(1440, 2560, image::Rgb([240, 240, 240]));
        let mut png = Vec::new();
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let (jpg, scale) = model_image(&png).unwrap();
        assert!(jpg.starts_with(&[0xFF, 0xD8]));
        assert!((scale - 2.0).abs() < 1e-9);
        let back = image::load_from_memory(&jpg).unwrap();
        assert_eq!((back.width(), back.height()), (720, 1280));
    }
}

pub mod sidecar {
    //! JSON-RPC 2.0 over stdio to the `loop-agent` process (one JSON object per line).
    //!
    //! Both ways: Loop calls the model process (`chat`, `reply`, …), and while it works on a
    //! call the model process may call back into Loop (`tool` — the 对话 model reading an
    //! account's persona, saving a memory). Those requests are answered by the [`Host`].
    use super::*;
    use std::collections::HashMap;

    type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<serde_json::Value>>>>>;

    /// Answers the model process's own requests: (method, params) → result.
    pub type Host = Arc<
        dyn Fn(String, serde_json::Value) -> BoxFut<'static, Result<serde_json::Value>>
            + Send
            + Sync,
    >;

    pub struct Sidecar {
        stdin: Arc<Mutex<ChildStdin>>,
        pending: Pending,
        next: AtomicU64,
        /// Set when the process's stdout closes (it exited or crashed).
        dead: Arc<std::sync::atomic::AtomicBool>,
        /// The last lines the process wrote to stderr: why it died, when it did.
        stderr_tail: Arc<std::sync::Mutex<std::collections::VecDeque<String>>>,
        _child: Child,
    }

    /// The line of a dead process's stderr that says why: the last error line, else the last line.
    pub fn exit_reason(tail: &[String]) -> Option<String> {
        let line = tail
            .iter()
            .rev()
            .find(|l| l.to_lowercase().contains("error"))
            .or_else(|| tail.iter().rev().find(|l| !l.trim().is_empty()))?;
        Some(line.trim().chars().take(300).collect())
    }

    impl Sidecar {
        /// `program` + `args`, e.g. `bun agent/src/main.ts` in development or the compiled binary.
        pub async fn spawn(
            program: PathBuf,
            args: Vec<String>,
            envs: Vec<(String, String)>,
        ) -> Result<Arc<Sidecar>> {
            Self::spawn_with_host(program, args, envs, None).await
        }

        /// Like [`Sidecar::spawn`], answering the process's requests with `host`.
        pub async fn spawn_with_host(
            program: PathBuf,
            args: Vec<String>,
            envs: Vec<(String, String)>,
            host: Option<Host>,
        ) -> Result<Arc<Sidecar>> {
            #[allow(unused_mut)]
            let mut cmd = Command::new(&program);
            #[cfg(windows)]
            {
                cmd.creation_flags(0x0800_0000); // no console window
            }
            let mut child = cmd
                .args(&args)
                .env_remove("LOOP_ANDROID_TOKEN")
                .envs(envs)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .with_context(|| format!("spawn agent {}", program.display()))?;
            let stdin = Arc::new(Mutex::new(child.stdin.take().context("agent stdin")?));
            let stdout = child.stdout.take().context("agent stdout")?;
            // stderr into Loop's log (it used to go to a terminal nobody sees), the last lines kept.
            let stderr_tail: Arc<std::sync::Mutex<std::collections::VecDeque<String>>> =
                Arc::default();
            if let Some(err) = child.stderr.take() {
                let tail = stderr_tail.clone();
                tokio::spawn(async move {
                    let mut lines = BufReader::new(err).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        if line.trim().is_empty() {
                            continue;
                        }
                        log::info!("agent: {line}");
                        let mut t = tail.lock().unwrap();
                        if t.len() >= 20 {
                            t.pop_front();
                        }
                        t.push_back(line);
                    }
                });
            }
            let writer = stdin.clone();
            let pending: Pending = Arc::default();
            let p = pending.clone();
            let dead = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let d = dead.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let Ok(msg) = serde_json::from_str::<serde_json::Value>(&line) else {
                        log::warn!("agent: non-json line: {line}");
                        continue;
                    };
                    // A request from the model process (it has a method): answer it. Without an id
                    // it is a notification (e.g. streamed 对话 text): hand it over, answer nothing.
                    if let Some(method) = msg.get("method").and_then(|m| m.as_str()) {
                        if msg.get("id").is_none() {
                            if let Some(h) = host.clone() {
                                let (method, params) = (
                                    method.to_string(),
                                    msg.get("params")
                                        .cloned()
                                        .unwrap_or(serde_json::Value::Null),
                                );
                                tokio::spawn(async move {
                                    let _ = h(method, params).await;
                                });
                            }
                            continue;
                        }
                        let id = msg.get("id").cloned().unwrap_or(serde_json::Value::Null);
                        let params = msg
                            .get("params")
                            .cloned()
                            .unwrap_or(serde_json::Value::Null);
                        let (host, w, method) = (host.clone(), writer.clone(), method.to_string());
                        tokio::spawn(async move {
                            let res = match host {
                                Some(h) => h(method.clone(), params).await,
                                None => Err(anyhow!("Loop 没有提供 {method}")),
                            };
                            let out = match res {
                                Ok(r) => {
                                    serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": r })
                                }
                                Err(e) => {
                                    serde_json::json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": format!("{e:#}") } })
                                }
                            };
                            let mut w = w.lock().await;
                            let _ = w.write_all(format!("{out}\n").as_bytes()).await;
                            let _ = w.flush().await;
                        });
                        continue;
                    }
                    let Some(id) = msg.get("id").and_then(|v| v.as_u64()) else {
                        continue;
                    };
                    let res = match msg.get("error") {
                        Some(e) => Err(anyhow!(
                            "agent error: {}",
                            e.get("message").and_then(|m| m.as_str()).unwrap_or("?")
                        )),
                        None => Ok(msg
                            .get("result")
                            .cloned()
                            .unwrap_or(serde_json::Value::Null)),
                    };
                    if let Some(tx) = p.lock().await.remove(&id) {
                        let _ = tx.send(res);
                    }
                }
                // Process ended: fail everything still waiting.
                d.store(true, Ordering::SeqCst);
                log::warn!("agent process exited");
                for (_, tx) in p.lock().await.drain() {
                    let _ = tx.send(Err(anyhow!("agent process exited")));
                }
            });
            Ok(Arc::new(Sidecar {
                stdin,
                pending,
                next: AtomicU64::new(1),
                dead,
                stderr_tail,
                _child: child,
            }))
        }

        pub fn is_dead(&self) -> bool {
            self.dead.load(Ordering::SeqCst)
        }

        pub async fn call(
            &self,
            method: &str,
            params: serde_json::Value,
        ) -> Result<serde_json::Value> {
            if self.is_dead() {
                let tail: Vec<String> = self.stderr_tail.lock().unwrap().iter().cloned().collect();
                match exit_reason(&tail) {
                    Some(why) => bail!("模型进程没有在运行（它启动后就退出了：{why}）"),
                    None => bail!("模型进程没有在运行"),
                }
            }
            let id = self.next.fetch_add(1, Ordering::SeqCst);
            let (tx, rx) = oneshot::channel();
            self.pending.lock().await.insert(id, tx);
            let msg = serde_json::json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
            {
                let mut w = self.stdin.lock().await;
                w.write_all(format!("{msg}\n").as_bytes()).await?;
                w.flush().await?;
            }
            // 对话 may search the web over several steps or write a long document, and may wait up to
            // five minutes for the user to allow a tool (an MCP write).
            let secs = if method == "chat" { 600 } else { 90 };
            match tokio::time::timeout(std::time::Duration::from_secs(secs), rx).await {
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
                let v = Sidecar::call(self, "locate", serde_json::to_value(req)?).await?;
                serde_json::from_value(v).context("bad locate result")
            })
        }
        fn call<'a>(
            &'a self,
            method: &'a str,
            params: serde_json::Value,
        ) -> BoxFut<'a, Result<serde_json::Value>> {
            Box::pin(Sidecar::call(self, method, params))
        }
    }

    impl Agent for Arc<Sidecar> {
        fn locate<'a>(&'a self, req: &'a LocateRequest) -> BoxFut<'a, Result<LocateResult>> {
            Agent::locate(&**self, req)
        }
        fn call<'a>(
            &'a self,
            method: &'a str,
            params: serde_json::Value,
        ) -> BoxFut<'a, Result<serde_json::Value>> {
            Agent::call(&**self, method, params)
        }
    }
}

#[cfg(test)]
mod sidecar_tests {
    use super::sidecar::{Host, Sidecar};
    use std::sync::{Arc, Mutex};

    // A model process that sends a notification (no id) before answering: the host gets it, and
    // Loop must not answer it (the process would read that answer as the next line).
    // The stand-in process is a bash script: not on Windows runners.
    #[cfg(unix)]
    #[tokio::test]
    async fn notifications_reach_the_host_and_get_no_answer() {
        let script = r#"read line
id=$(echo "$line" | sed 's/.*"id":\([0-9]*\).*/\1/')
echo '{"jsonrpc":"2.0","method":"chat_delta","params":{"key":"k","delta":"你好"}}'
if read -t 1 extra; then r=true; else r=false; fi
echo "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"answered\":$r}}"
"#;
        let got: Arc<Mutex<Vec<(String, serde_json::Value)>>> = Arc::default();
        let g = got.clone();
        let host: Host = Arc::new(move |m, p| {
            g.lock().unwrap().push((m, p));
            Box::pin(async { Ok(serde_json::Value::Null) })
        });
        let s = Sidecar::spawn_with_host(
            "bash".into(),
            vec!["-c".into(), script.into()],
            vec![],
            Some(host),
        )
        .await
        .unwrap();
        let r = s.call("chat", serde_json::json!({})).await.unwrap();
        assert_eq!(r["answered"], false, "a notification gets no answer");
        let got = got.lock().unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(
            (got[0].0.as_str(), got[0].1["delta"].as_str()),
            ("chat_delta", Some("你好"))
        );
    }

    // A model process that dies at start (a missing package, say): the next call says why, from
    // what it wrote to stderr, instead of a bare "not running".
    #[cfg(unix)]
    #[tokio::test]
    async fn a_process_that_dies_says_why() {
        let script = r#"echo "loading..." >&2; echo "error: Cannot find module '@x/y' from 'harness.ts'" >&2; echo "Bun v1.4" >&2; exit 1"#;
        let s = Sidecar::spawn("bash".into(), vec!["-c".into(), script.into()], vec![])
            .await
            .unwrap();
        for _ in 0..50 {
            if s.is_dead() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let e = s
            .call("chat", serde_json::json!({}))
            .await
            .unwrap_err()
            .to_string();
        assert!(
            e.contains("模型进程没有在运行") && e.contains("Cannot find module '@x/y'"),
            "{e}"
        );
    }

    #[test]
    fn the_reason_is_the_last_error_line() {
        use super::sidecar::exit_reason;
        let l = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(
            exit_reason(&l(&["a", "error: boom", "Bun v1"])).as_deref(),
            Some("error: boom")
        );
        assert_eq!(
            exit_reason(&l(&["a", "last words", ""])).as_deref(),
            Some("last words")
        );
        assert_eq!(exit_reason(&[]), None);
    }
}
