//! Each stdio connection owns its jobs. --catalog limits external discovery to metadata.
mod runner;
mod sma_setup;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use sma_mcp::catalog::{Request, Script, ScriptFile, safe_serial};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio_util::sync::CancellationToken;

// A claim survives process loss. Only the digest is retained on disk. Loop owns
// the complete receipt and decides whether another user-confirmed run is needed.
fn claim(root: &std::path::Path, id: &str, fingerprint: &[u8; 32]) -> Result<bool> {
    use sha2::{Digest, Sha256};
    use std::io::Write;
    let dir = root.join("claims");
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{:x}", Sha256::digest(id.as_bytes())));
    match std::fs::File::create_new(&path) {
        Ok(mut file) => {
            file.write_all(fingerprint)?;
            file.sync_all()?;
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            ensure!(
                std::fs::read(path)? == fingerprint,
                "任务 ID 已使用，请先核实之前的结果"
            );
            Ok(false)
        }
        Err(e) => Err(e.into()),
    }
}

struct Job {
    state: Arc<Mutex<Value>>,
    device: String,
    fingerprint: [u8; 32],
    cancel: CancellationToken,
    worker: tokio::task::JoinHandle<()>,
}
#[derive(Default)]
struct Service {
    catalog_only: bool,
    jobs: HashMap<String, Job>,
}
fn tools(catalog_only: bool) -> Vec<Value> {
    let mut list = Vec::new();
    let mut tool = |name: &str, description: &str, properties: Value, required: Value| {
        list.push(json!({"name":name,"description":description,"annotations":{"readOnlyHint":matches!(name,"sma_search"|"sma_describe"|"sma_status"|"sma_progress"|"sma_result")},"inputSchema":{"type":"object","properties":properties,"required":required,"additionalProperties":false}}));
    };
    let text = json!({"type":"string","minLength":1});
    tool(
        "sma_search",
        "按平台、关键词或业务类型检索脚本",
        json!({"platform":text,"intent":text}),
        json!([]),
    );
    tool(
        "sma_describe",
        "查询参数、动作授权和素材类型",
        json!({"script":text}),
        json!(["script"]),
    );
    if !catalog_only {
        tool("sma_status", "查看环境检查和安装进度", json!({}), json!([]));
        tool(
            "sma_setup",
            "检查、修复或取消环境安装",
            json!({"cancel":{"type":"boolean"},"component":text,"path":text}),
            json!([]),
        );
        tool(
            "sma_run",
            "在已独占设备执行已确认的任务，按 taskId 去重",
            json!({"taskId":text,"device":text,"script":text,"account":text,"params":{"type":"object"},"allow":{"type":"array","items":text},"expectedHandle":text,"allowInstall":{"type":"boolean"},"gateway":{"type":"object"}}),
            json!(["taskId", "device", "script", "account", "params"]),
        );
        for (name, desc) in [
            ("sma_progress", "查询进度"),
            ("sma_result", "读取业务回执"),
            ("sma_cancel", "请求中断并回收会话"),
        ] {
            tool(name, desc, json!({"taskId":text}), json!(["taskId"]));
        }
    }
    list
}
fn field<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .with_context(|| format!("缺少 {key}"))
}
impl Service {
    fn call(&mut self, name: &str, args: Value) -> Result<Value> {
        if name == "sma_search" {
            let platform = args["platform"].as_str().unwrap_or("").to_lowercase();
            let intent = args["intent"].as_str().unwrap_or("").to_lowercase();
            let scripts: Vec<_> = loop_core::sma::scripts()
                .map(|s| s.spec())
                .filter(|s| {
                    let index = format!(
                        "{} {} {} {} {}",
                        s.platform, s.id, s.title, s.intent, s.kind
                    )
                    .to_lowercase();
                    index.contains(&platform) && index.contains(&intent)
                })
                .map(|s| json!({"id":s.id,"title":s.title,"platform":s.platform,"kind":s.kind}))
                .collect();
            return Ok(json!({"scripts":scripts}));
        }
        if name == "sma_describe" {
            let script = Script::find(field(&args, "script")?).context("脚本不可执行")?;
            return Ok(json!(script.spec()));
        }
        ensure!(!self.catalog_only, "请通过 Loop 确认卡提交设备任务");
        match name {
            "sma_status" => Ok(json!(sma_setup::loop_sma_env_state())),
            "sma_setup" => {
                if args["cancel"] == true {
                    sma_setup::loop_sma_env_cancel();
                } else {
                    let action = if let Some(key) = args["component"].as_str() {
                        sma_setup::Action::Choose(key.into(), field(&args, "path")?.into())
                    } else {
                        sma_setup::Action::Check
                    };
                    sma_setup::start(action).map_err(anyhow::Error::msg)?;
                }
                Ok(json!(sma_setup::loop_sma_env_state()))
            }
            "sma_run" => self.run(args),
            "sma_progress" | "sma_result" | "sma_cancel" => {
                let job = self
                    .jobs
                    .get(field(&args, "taskId")?)
                    .context("任务不存在")?;
                if name == "sma_cancel" {
                    job.cancel.cancel();
                }
                Ok(job.state.lock().unwrap().clone())
            }
            _ => bail!("未知工具"),
        }
    }
    fn run(&mut self, mut args: Value) -> Result<Value> {
        let id = field(&args, "taskId")?.to_owned();
        let device = field(&args, "device")?.to_owned();
        ensure!(safe_serial(&device), "设备地址格式不支持");
        let gateway = serde_json::from_value(
            args.as_object_mut()
                .context("需要参数对象")?
                .remove("gateway")
                .unwrap_or(Value::Null),
        )?;
        use sha2::{Digest, Sha256};
        let fingerprint: [u8; 32] = Sha256::digest(serde_json::to_vec(&args)?).into();
        if let Some(previous) = self.jobs.get(&id) {
            ensure!(
                previous.fingerprint == fingerprint,
                "任务 ID 已用于其他参数"
            );
            return Ok(previous.state.lock().unwrap().clone());
        }
        ensure!(
            !self
                .jobs
                .values()
                .any(|j| j.device == device && !j.worker.is_finished()),
            "设备正在执行任务"
        );
        let mut request: Request = serde_json::from_value(
            json!({"_thread":id,"account":args["account"],"script":args["script"],"params":args["params"],"allow":args.get("allow").cloned().unwrap_or(json!([]))}),
        )?;
        request.expected_handle = args["expectedHandle"].as_str().unwrap_or_default().into();
        request.validate()?;
        let rt = sma_setup::runtime()?;
        let source = request.script.source(&sma_setup::root().join("script"))?;
        if !claim(&sma_setup::root(), &id, &fingerprint)? {
            return Ok(
                json!({"taskId":id,"status":"outcome_unknown","error":"此前已接收过此任务，请核对历史回执"}),
            );
        }
        if self.jobs.len() >= 256 {
            self.jobs.retain(|_, job| !job.worker.is_finished());
        }
        let install = args["allowInstall"] == true;
        let cancel = CancellationToken::new();
        let state = Arc::new(Mutex::new(json!({"taskId":id,"status":"queued"})));
        let current = state.clone();
        let token = cancel.clone();
        let serial = device.clone();
        let worker = tokio::spawn(async move {
            let result = runner::execute_with_agent(
                rt,
                &request,
                &serial,
                &source,
                token.clone(),
                install,
                gateway,
                |text| {
                    let mut v = current.lock().unwrap();
                    v["status"] = json!("running");
                    v["message"] = json!(text);
                },
            )
            .await;
            let mut v = current.lock().unwrap();
            match result {
                Ok(out) => {
                    v["status"] = json!("succeeded");
                    v["result"] = json!(out);
                }
                Err(e) => {
                    let needs_user = e.to_string().contains("请在手机上处理");
                    let uncertain = e.is::<runner::CleanupFailed>()
                        || e.to_string().contains("未确认")
                        || !request.allow.is_empty();
                    v["cleanupFailed"] = json!(e.is::<runner::CleanupFailed>());
                    v["status"] = json!(if needs_user {
                        "needs_user"
                    } else if uncertain {
                        "outcome_unknown"
                    } else if token.is_cancelled() {
                        "cancelled"
                    } else {
                        "failed"
                    });
                    v["error"] = json!(e.to_string());
                }
            }
        });
        self.jobs.insert(
            id,
            Job {
                state: state.clone(),
                device,
                fingerprint,
                cancel,
                worker,
            },
        );
        Ok(state.lock().unwrap().clone())
    }
    fn reply(&mut self, r: Value) -> Option<Value> {
        let id = r.get("id")?;
        let result = match r["method"].as_str() {
            Some("initialize") => {
                json!({"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"sma-mcp","version":env!("CARGO_PKG_VERSION")}})
            }
            Some("ping") => json!({}),
            Some("tools/list") => json!({"tools":tools(self.catalog_only)}),
            Some("tools/call") => {
                let p = &r["params"];
                match self.call(
                    p["name"].as_str().unwrap_or_default(),
                    p["arguments"].clone(),
                ) {
                    Ok(v) => {
                        json!({"content":[{"type":"text","text":v.to_string()}],"structuredContent":v})
                    }
                    Err(e) => {
                        json!({"isError":true,"content":[{"type":"text","text":e.to_string()}]})
                    }
                }
            }
            _ => {
                return Some(
                    json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}}),
                );
            }
        };
        Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
    }
}
#[tokio::main]
async fn main() -> Result<()> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let mut service = Service {
        catalog_only: std::env::args().any(|a| a == "--catalog"),
        ..Service::default()
    };
    let mut input = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = input.next_line().await? {
        match serde_json::from_str(&line) {
            Ok(req) => {
                if let Some(answer) = service.reply(req) {
                    println!("{answer}");
                }
            }
            Err(_) => println!(
                "{}",
                json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}})
            ),
        }
    }
    sma_setup::loop_sma_env_cancel();
    for job in service.jobs.values() {
        job.cancel.cancel();
    }
    for job in service.jobs.into_values() {
        let _ = job.worker.await;
    }
    Ok(())
}

#[test]
fn restart_cannot_replay_the_same_task() -> Result<()> {
    let root = std::env::temp_dir().join(loop_core::runlog::new_id("sma-claim"));
    assert!(claim(&root, "job1", &[1; 32])?);
    assert!(!claim(&root, "job1", &[1; 32])?);
    assert!(claim(&root, "job1", &[2; 32]).is_err());
    std::fs::remove_dir_all(root)?;
    Ok(())
}
