//! 桌面授权限定分区与时间。正式地址和发布公钥由宿主构建配置提供，私有联调继续使用回环端口。
pub(crate) mod task_reports;
use anyhow::{Result, ensure};
use loop_core::{
    engine_host::IdleFeedback, idle::IdleLearning, phone::BoxFut, runlog::now_ms,
    settings::Settings,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Consent {
    enabled: bool,
    scope: String,
    port: u16,
    mode: String,
    since_ms: i64,
    #[serde(default)]
    skill_trials: bool,
    #[serde(default)]
    origin: Option<String>,
}

fn deployment() -> Option<(String, Value)> {
    let mut origin = option_env!("LOOP_EVOLUTION_ORIGIN").map(str::to_owned);
    let mut keys = option_env!("LOOP_EVOLUTION_PUBLIC_KEYS").map(str::to_owned);
    if cfg!(debug_assertions) {
        origin = std::env::var("LOOP_EVOLUTION_ORIGIN").ok().or(origin);
        keys = std::env::var("LOOP_EVOLUTION_PUBLIC_KEYS").ok().or(keys);
    }
    // 自定义部署必须完整指定地址和公钥，避免跨部署混用。
    let (origin, value) = match (origin, keys) {
        (None, None) => {
            let built_in: Value =
                serde_json::from_str(include_str!("../../deploy/cloud/desktop.json")).ok()?;
            (
                built_in["origin"].as_str()?.to_owned(),
                built_in["releaseKeys"].clone(),
            )
        }
        (Some(origin), Some(keys)) => (origin, serde_json::from_str(&keys).ok()?),
        _ => return None,
    };
    let url = reqwest::Url::parse(&origin).ok()?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    if url.scheme() != "https"
        && !(cfg!(debug_assertions)
            && url.scheme() == "http"
            && url.host_str() == Some("127.0.0.1"))
    {
        return None;
    }
    let pinned = value.as_object()?;
    if pinned.is_empty()
        || pinned.values().any(|v| {
            !v.as_str()
                .is_some_and(|s| s.starts_with("-----BEGIN PUBLIC KEY-----"))
        })
    {
        return None;
    }
    Some((url.origin().ascii_serialization(), value))
}

fn consent(s: &Settings, scope: &str) -> Option<Consent> {
    let c: Consent = serde_json::from_value(s.extra.get("idleFeedback")?.clone()).ok()?;
    (IdleLearning::from_settings(s).enabled
        && c.enabled
        && !scope.is_empty()
        && c.scope == scope
        && match c.origin.as_deref() {
            None => c.port >= 1024,
            Some(origin) => deployment().is_some_and(|(url, _)| url == origin),
        }
        && matches!(c.mode.as_str(), "aggregate" | "samples" | "receive")
        && (1..=now_ms()).contains(&c.since_ms))
    .then_some(c)
}

pub(crate) struct LocalFeedback<F> {
    grant: Consent,
    still_idle: F,
}

impl<F: Fn() -> bool + Sync> LocalFeedback<F> {
    pub(crate) fn new(settings: &Settings, scope: &str, still_idle: F) -> Option<Self> {
        Some(Self {
            grant: consent(settings, scope)?,
            still_idle,
        })
    }
}

fn permitted(path: &str, body: &str, grant: &Consent) -> bool {
    if path == "/v1/evolution/installations" && grant.origin.is_some() && body.len() <= 1024 {
        let Ok(value) = serde_json::from_str::<Value>(body) else {
            return false;
        };
        return value.as_object().is_some_and(|m| m.len() == 2)
            && value["installationId"]
                .as_str()
                .is_some_and(|s| s.starts_with("anon-") && s.len() == 29)
            && value["publicKey"]
                .as_str()
                .is_some_and(|s| s.starts_with("-----BEGIN PUBLIC KEY-----"));
    }
    if path == "/v1/evolution/ingest" {
        if grant.mode == "receive" || body.len() > 256 * 1024 {
            return false;
        }
        let Ok(pkg) = serde_json::from_str::<Value>(body) else {
            return false;
        };
        return pkg["consent"]["mode"] == grant.mode
            && pkg["consent"]["policyVersion"] == "2026-12-16"
            && (grant.mode == "samples" || pkg.get("cases").is_none())
            && pkg["sampleWindow"]["from"]
                .as_str()
                .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
                .is_some_and(|t| t.timestamp_millis() >= grant.since_ms);
    }
    if let Some(query) = path.strip_prefix("/v1/evolution/bundles?") {
        static QUERY: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(concat!(
                r"^installationId=anon-[a-f0-9]{24}&clientVersion=[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}",
                r"&engineMajor=[0-9]{1,5}(&appHash=app-[a-f0-9]{16})?$"
            ))
            .unwrap()
        });
        return body.is_empty() && QUERY.is_match(query);
    }
    let Ok(receipt) = serde_json::from_str::<Value>(body) else {
        return false;
    };
    if matches!(receipt["status"].as_str(), Some("usage" | "effect")) {
        if grant.mode == "receive"
            || (receipt["status"] == "effect" && grant.mode != "samples")
            || !receipt["sinceMs"]
                .as_i64()
                .is_some_and(|ms| ms >= grant.since_ms)
        {
            return false;
        }
    } else if !matches!(
        receipt["status"].as_str(),
        Some("installed" | "reverted" | "rejected")
    ) || receipt.get("counters").is_some()
        || receipt.get("effect").is_some()
    {
        return false;
    }
    path.strip_prefix("/v1/evolution/bundles/bnd-")
        .and_then(|s| s.strip_suffix("/receipt"))
        .is_some_and(|id| {
            id.len() == 16
                && id.bytes().all(|c| c.is_ascii_hexdigit())
                && !body.is_empty()
                && body.len() <= 1024
        })
}

impl<F: Fn() -> bool + Sync> IdleFeedback for LocalFeedback<F> {
    fn config(&self) -> Option<Value> {
        if !(self.still_idle)() {
            return None;
        }
        let mut cfg = json!({"mode": self.grant.mode,"sinceMs":self.grant.since_ms,"port":self.grant.port,"skillTrials":self.grant.skill_trials});
        if let Some(origin) = &self.grant.origin {
            let (url, keys) = deployment()?;
            if &url != origin {
                return None;
            }
            cfg["origin"] = json!(url);
            cfg["releaseKeys"] = keys;
        }
        Some(cfg)
    }
    fn request(&self, params: Value) -> BoxFut<'_, Result<Value>> {
        Box::pin(async move {
            let r: Request = serde_json::from_value(params)?;
            ensure!(permitted(&r.path, &r.body, &self.grant), "不允许的回流请求");
            ensure!((self.still_idle)(), "同步授权已变化或手机正在使用");
            let origin = self
                .grant
                .origin
                .clone()
                .unwrap_or_else(|| format!("http://127.0.0.1:{}", self.grant.port));
            let result = send_request(&origin, r).await?;
            ensure!((self.still_idle)(), "空闲窗口已关闭");
            Ok(result)
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    path: String,
    body: String,
    key_id: String,
    at: String,
    signature: String,
}
async fn send_request(origin: &str, r: Request) -> Result<Value> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(4))
        .build()?;
    let url = format!("{origin}{}", r.path);
    let req = if r.body.is_empty() {
        client.get(url)
    } else {
        client.post(url).body(r.body)
    };
    let mut response = req
        .header("Content-Type", "application/json")
        .header("X-Client-Key-Id", r.key_id)
        .header("X-Request-Time", r.at)
        .header("X-Request-Signature", r.signature)
        .send()
        .await?;
    // 保留上报的业务拒绝与限流原因，交给引擎分别隔离或退避。
    ensure!(
        response.status().is_success()
            || (r.path.ends_with("/receipt") && response.status().as_u16() == 400)
            || (r.path == "/v1/evolution/ingest"
                && matches!(response.status().as_u16(), 400 | 413 | 422 | 429)),
        "回流服务未成功应答"
    );
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(data.len() + chunk.len() <= 1024 * 1024, "回流应答过大");
        data.extend_from_slice(&chunk);
    }
    Ok(serde_json::from_slice(&data)?)
}

pub(crate) fn for_partition<'a>(
    engine: &'a std::sync::Arc<crate::engine::Engine>,
    part: &'a loop_core::idle::Partition,
    settings: &Settings,
) -> Option<impl IdleFeedback + 'a> {
    let initial = consent(settings, &part.scope)?;
    LocalFeedback::new(settings, &part.scope, move || {
        super::idle::phone_idle(engine, &part.phone_id)
            && crate::phone_engine_settings::load(&engine.paths.settings)
                .ok()
                .and_then(|s| consent(&s, &part.scope))
                .as_ref()
                == Some(&initial)
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FeedbackChange {
    scope: String,
    mode: String,
    expected_since: Option<i64>,
}

fn clear_pending(dir: &std::path::Path) -> Result<()> {
    let cloud = dir.join("cloud");
    if !cloud.exists() {
        return Ok(());
    }
    ensure!(!cloud.is_symlink(), "反馈目录不可用");
    for entry in std::fs::read_dir(cloud)? {
        let entry = entry?;
        let key = entry.file_name();
        if !entry.file_type()?.is_dir()
            || key.len() != 64
            || !key.to_string_lossy().bytes().all(|b| b.is_ascii_hexdigit())
        {
            continue;
        }
        let outbox = entry.path().join("outbox");
        if outbox.is_symlink() {
            continue;
        }
        let pending = outbox.join("pending");
        if pending.is_dir() && !pending.is_symlink() {
            std::fs::remove_dir_all(pending)?;
        }
    }
    Ok(())
}

pub(crate) fn save_sync_status(dir: &std::path::Path, result: &Result<Value, String>) {
    if result.as_ref().is_ok_and(|r| r["ran"] != true) {
        return;
    }
    let report = result.as_ref().ok();
    let failed = report.is_none_or(|r| {
        r["warnings"].as_array().is_some_and(|a| !a.is_empty())
            || r["uploads"]["rejected"].as_u64().unwrap_or(0) > 0
            || r["uploads"]["retryable"].as_u64().unwrap_or(0) > 0
    });
    let pending = report
        .and_then(|r| r["outbox"]["pending"].as_u64())
        .unwrap_or(0);
    let status = json!({"lastSync":now_ms(),"failed":failed,"pending":pending});
    let _ = std::fs::write(dir.join("sync-status.json"), status.to_string());
}

static MANUAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static EDIT: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn erase_path(settings: &std::path::Path) -> std::path::PathBuf {
    settings.with_file_name("feedback-erasure.json")
}

fn validate_erasure(request: &Request, through: i64) -> Result<()> {
    let body: Value = serde_json::from_str(&request.body)?;
    let id = body["installationId"].as_str().unwrap_or_default();
    ensure!(
        request.path == "/v1/evolution/installations/erase"
            && request.body.len() <= 512
            && body.as_object().is_some_and(|m| m.len() == 3)
            && body["publicKey"]
                .as_str()
                .is_some_and(|s| s.starts_with("-----BEGIN PUBLIC KEY-----"))
            && body["throughMs"] == through
            && id.len() == 29
            && id.starts_with("anon-")
            && id[5..].bytes().all(|c| c.is_ascii_hexdigit())
            && request.key_id == format!("inst-{}", &id[5..]),
        "撤回请求不匹配"
    );
    Ok(())
}

#[tauri::command]
pub(crate) async fn loop_erase_feedback(
    state: tauri::State<'_, crate::AppState>,
    expected_since: Option<i64>,
) -> Result<String, String> {
    let _erasing = MANUAL
        .try_lock()
        .map_err(|_| "撤回正在进行，请稍后重新读取")?;
    let (origin, _) = deployment().ok_or("当前版本未配置进化服务")?;
    let path = &state.engine.paths.settings;
    let pending = erase_path(path);
    let root = state.engine.paths.runs.with_file_name("phone-engine");
    let (through, engine_root) = {
        let _lock = EDIT.lock().map_err(|_| "反馈设置暂时不可用")?;
        let mut settings = crate::phone_engine_settings::load(path)?;
        let old = settings
            .extra
            .get("idleFeedback")
            .cloned()
            .unwrap_or(Value::Null);
        if old["sinceMs"].as_i64() != expected_since {
            return Err("设置已变化，请重新读取".into());
        }
        if old["enabled"] == true && old["origin"] != origin {
            return Err("当前设置指向另一项联调服务".into());
        }
        let engine_root = crate::phone_engine_settings::local_engine(
            &settings,
            &crate::phone_engine_settings::default_root(),
        )?;
        let through = if pending.exists() {
            let raw = std::fs::read(&pending).map_err(|_| "读取撤回进度失败")?;
            let job: Value = serde_json::from_slice(&raw).map_err(|_| "撤回进度格式错误")?;
            if job["origin"] != origin {
                return Err("待撤回材料属于其他服务，请恢复原服务配置".into());
            }
            job["throughMs"].as_i64().ok_or("撤回时间无效")?
        } else {
            let now = now_ms();
            let temp = pending.with_extension("tmp");
            std::fs::write(&temp, json!({"origin":origin,"throughMs":now}).to_string())
                .and_then(|_| std::fs::rename(temp, &pending))
                .map_err(|_| "无法保存撤回进度")?;
            now
        };
        settings.extra.remove("idleFeedback");
        loop_core::settings::save(path, &settings).map_err(|_| "关闭同步失败，请重试")?;
        state.engine.orch.stop_idle_checks();
        for part in loop_core::idle::list_partitions(&root) {
            if !part.dir.is_symlink() {
                clear_pending(&part.dir).map_err(|_| "待发队列清理失败，请重试")?;
            }
        }
        (through, engine_root)
    };
    let data_dir = root.join(".erasure");
    let request =
        loop_core::engine_host::feedback_erasure_request(&engine_root, &data_dir, &origin, through)
            .await
            .map_err(|_| "同步已关闭，无法生成撤回请求，请重试")?;
    let message = if let Some(value) = request {
        let request: Request = serde_json::from_value(value).map_err(|_| "撤回请求无效")?;
        validate_erasure(&request, through).map_err(|e| e.to_string())?;
        let response = send_request(&origin, request)
            .await
            .map_err(|_| "同步已关闭，云端撤回未确认，联网后请重试")?;
        if response["ok"] != true {
            return Err("云端撤回未确认，请重试".into());
        }
        "已关闭同步，云端已确认撤回本次安装的反馈包、使用回执和主动诊断材料"
    } else {
        "本机尚未生成该服务的安装身份，已关闭同步"
    };
    std::fs::remove_file(pending).map_err(|_| "未能清理撤回进度，请重试")?;
    Ok(message.into())
}

#[tauri::command]
pub(crate) fn loop_learning_feedback(
    state: tauri::State<'_, crate::AppState>,
    change: Option<FeedbackChange>,
) -> Result<Value, String> {
    let _lock = EDIT.lock().map_err(|_| "反馈设置暂时不可用")?;
    let path = &state.engine.paths.settings;
    let mut settings = crate::phone_engine_settings::load(path)?;
    let root = state.engine.paths.runs.with_file_name("phone-engine");
    let mut parts = loop_core::idle::list_partitions(&root);
    let phones = loop_core::view::phones(&state.store).map_err(|_| "无法读取手机列表")?;
    // 新安装可以在第一次任务前选定手机与应用。用户保存时才为该应用创建分区。
    for phone in &phones {
        for app in [
            "com.xingin.xhs",
            "com.ss.android.ugc.aweme",
            "com.sankuai.meituan",
            "com.tencent.mm",
        ] {
            let (scope, _) = crate::phone_task_cmds::app_scope(&state.store, &phone.id, app, None)
                .map_err(|_| "无法读取手机账号范围")?;
            if !parts.iter().any(|p| p.scope == scope) {
                parts.push(loop_core::idle::Partition {
                    dir: root.join(&scope),
                    scope,
                    phone_id: phone.id.clone(),
                    app: app.into(),
                });
            }
        }
    }
    let old = settings
        .extra
        .get("idleFeedback")
        .cloned()
        .unwrap_or(Value::Null);
    let destination = deployment().map(|(url, _)| url).unwrap_or_default();
    if let Some(change) = change {
        if change.mode != "off" && erase_path(path).exists() {
            return Err("请先完成已提交的撤回请求".into());
        }
        if old["sinceMs"].as_i64() != change.expected_since {
            return Err("设置已变化，请重新读取后再保存".into());
        }
        let previous = parts.iter().find(|p| old["scope"] == p.scope);
        if change.mode == "off" {
            settings.extra.remove("idleFeedback");
        } else {
            if !matches!(change.mode.as_str(), "aggregate" | "samples" | "receive")
                || destination.is_empty()
            {
                return Err("当前版本尚未配置可用的进化服务和发布公钥".into());
            }
            let part = parts
                .iter()
                .find(|p| p.scope == change.scope && phones.iter().any(|ph| ph.id == p.phone_id))
                .ok_or("请选择已有的手机和应用")?;
            if !part.dir.join(loop_core::idle::MANIFEST).exists() {
                let (scope, accounts) = crate::phone_task_cmds::app_scope(
                    &state.store,
                    &part.phone_id,
                    &part.app,
                    None,
                )
                .map_err(|_| "无法核对手机账号范围")?;
                if scope != part.scope {
                    return Err("手机账号已变化，请重新选择".into());
                }
                std::fs::create_dir_all(&part.dir).map_err(|_| "无法建立本地知识目录")?;
                loop_core::idle::write_scope_manifest(
                    &part.dir,
                    &part.phone_id,
                    &part.app,
                    &accounts,
                )
                .map_err(|_| "无法保存知识范围")?;
            }
            settings.extra.insert("idleFeedback".into(), json!({"scope":change.scope, "enabled":true,
                "port":443,"origin":destination,"mode":change.mode,"sinceMs":now_ms(),"skillTrials":false}));
        }
        loop_core::settings::save(path, &settings).map_err(|_| "反馈设置保存失败")?;
        if let Some(part) = previous {
            state.engine.orch.interrupt_idle(&part.phone_id);
            clear_pending(&part.dir).map_err(|_| "设置已保存，旧队列已停用，清理待发文件失败")?;
        }
    }
    let partitions: Vec<_> = parts.iter().map(|part| {
        let status = std::fs::read(part.dir.join("sync-status.json")).ok()
            .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok()).unwrap_or(Value::Null);
        let phone = phones.iter().find(|p| p.id == part.phone_id).map(|p| &p.name).unwrap_or(&part.phone_id);
        let app = loop_core::devinfo::app_name(&part.app);
        json!({"scope":part.scope,"phone":phone,"app":if app.is_empty() { &part.app } else { &app },
            "lastSync":status["lastSync"], "failed":status["failed"]==true, "pending":status["pending"].as_u64().unwrap_or(0)})
    }).collect();
    let saved = settings
        .extra
        .get("idleFeedback")
        .cloned()
        .unwrap_or(Value::Null);
    let active = saved["enabled"] == true;
    Ok(
        json!({"destination":if active { saved["origin"].as_str().unwrap_or("本机联调") } else { &destination },
        "idleEnabled":IdleLearning::from_settings(&settings).enabled,"scope":saved["scope"].as_str().unwrap_or_default(),
        "mode":if active {saved["mode"].as_str().unwrap_or("off")} else {"off"},
        "erasePending":erase_path(path).exists(),"canErase":!destination.is_empty() && (!active || saved["origin"]==destination),
        "sinceMs":saved["sinceMs"],"partitions":partitions}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    fn settings() -> Settings {
        let mut s = Settings::default();
        s.extra.insert(
            "idleFeedback".into(),
            json!({"enabled":true,"scope":"phone","port":18787,"mode":"samples","sinceMs":1}),
        );
        s
    }

    #[test]
    fn erasure_is_bound_to_identity_and_time_and_excluded_from_background_sync() {
        let mut request = Request {
            path: "/v1/evolution/installations/erase".into(),
            body: json!({"installationId":"anon-0123456789abcdef01234567","throughMs":42,"publicKey":"-----BEGIN PUBLIC KEY-----"})
                .to_string(),
            key_id: "inst-0123456789abcdef01234567".into(),
            at: "".into(),
            signature: "".into(),
        };
        assert!(validate_erasure(&request, 42).is_ok());
        assert!(validate_erasure(&request, 41).is_err());
        assert!(!permitted(
            &request.path,
            &request.body,
            &consent(&settings(), "phone").unwrap()
        ));
        request.key_id = "other".into();
        assert!(validate_erasure(&request, 42).is_err());
    }

    #[test]
    fn explicit_partition_grant_and_idle_window_required() {
        assert!(consent(&Settings::default(), "phone").is_none());
        let mut s = settings();
        assert!(consent(&s, "other").is_none());
        let idle = AtomicBool::new(true);
        let port = LocalFeedback::new(&s, "phone", || idle.load(Ordering::Relaxed)).unwrap();
        assert_eq!(port.config().unwrap()["skillTrials"], false);
        s.extra.get_mut("idleFeedback").unwrap()["skillTrials"] = json!(true);
        let authorized = LocalFeedback::new(&s, "phone", || true).unwrap();
        assert_eq!(authorized.config().unwrap()["skillTrials"], true);
        assert!(LocalFeedback::new(&s, "another", || true).is_none());
        idle.store(false, Ordering::Relaxed);
        assert!(port.config().is_none());
        s.extra
            .insert("idleLearning".into(), json!({"enabled":false}));
        assert!(consent(&s, "phone").is_none());
        s.extra.remove("idleLearning");
        s.extra.get_mut("idleFeedback").unwrap()["mode"] = json!("off");
        assert!(consent(&s, "phone").is_none());
    }

    #[test]
    fn local_routes_are_bounded_by_consent() {
        let mut grant = consent(&settings(), "phone").unwrap();
        grant.mode = "receive".into();
        let path = "/v1/evolution/bundles?installationId=anon-0123456789abcdef01234567&clientVersion=0.2.39&engineMajor=0";
        assert!(permitted(path, "", &grant));
        assert!(permitted(
            &format!("{path}&appHash=app-0123456789abcdef"),
            "",
            &grant
        ));
        assert!(!permitted(
            &format!("{path}&appHash=com.example.app"),
            "",
            &grant
        ));
        assert!(!permitted(&format!("{path}&note=private"), "", &grant));
        assert!(!permitted(
            "/v1/evolution/ingest",
            r#"{"consent":{"mode":"receive"}}"#,
            &grant
        ));
        for op in ["history", "submit", "withdraw"] {
            assert!(!permitted(
                &format!("/v1/evolution/diagnostics/{op}"),
                "{}",
                &grant
            ));
        }
        grant.mode = "aggregate".into();
        let path = "/v1/evolution/bundles/bnd-0123456789abcdef/receipt";
        let effect = r#"{"status":"effect","sinceMs":2,"effect":{}}"#;
        assert!(!permitted(path, effect, &grant));
        grant.mode = "samples".into();
        assert!(permitted(path, effect, &grant));
        grant.mode = "aggregate".into();
        let mut body = json!({"consent":{"mode":"aggregate","policyVersion":"2026-12-16"},"sampleWindow":{"from":"2026-12-17T00:00:00.000Z"}});
        assert!(permitted("/v1/evolution/ingest", &body.to_string(), &grant));
        body["cases"] = json!([]);
        assert!(!permitted(
            "/v1/evolution/ingest",
            &body.to_string(),
            &grant
        ));
        assert!(!permitted("/v1/evolution/rebuild", "", &grant));
        assert!(!permitted("http://example.invalid/", "", &grant));
        assert!(!permitted("/v1/evolution/bundles/../receipt", "{}", &grant));
    }

    #[tokio::test]
    #[ignore = "需要先准备独立的合成分区并启动 evolution-local"]
    async fn idle_feedback_local_exchange() -> Result<()> {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap();
        let dir = std::env::var_os("LOOP_TEST_FEEDBACK_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| root.join("tmp/evolution-smoke/idle"));
        let engine_root = std::env::var_os("LOOP_TEST_ENGINE_ROOT")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| root.join("engine"));
        let mut s = settings();
        s.extra.get_mut("idleFeedback").unwrap()["sinceMs"] = json!(now_ms() - 3_600_000);
        let port = LocalFeedback::new(&s, "phone", || true).unwrap();
        let routes = json!({"consent":{"screenshots":false,"uiTree":false,"acknowledgedAt":"2026-12-11"},"endpoints":{"local":{"baseUrl":"http://127.0.0.1:9","apiKey":"test"}},"roles":{"default":{"endpoint":"local","model":"test-model"}}});
        for first in [true, false] {
            let result = loop_core::engine_host::run_idle_with_feedback(
                &engine_root,
                &routes,
                &dir,
                "fixture",
                3,
                None,
                None,
                Some(&port),
            )
            .await?;
            assert!(result.jobs.is_none());
            let cycle = result.cycle.unwrap();
            assert_eq!(cycle["report"]["ran"], false);
            let sync = result.sync.unwrap().unwrap();
            println!("idle feedback: {sync}");
            assert_eq!(sync["ran"], first);
            if first {
                assert_eq!(sync["uploads"]["uploaded"], 1);
                assert_eq!(sync["installed"], 1);
                assert_eq!(sync["warnings"], json!([]));
                let stored: Value =
                    serde_json::from_slice(&std::fs::read(dir.join("knowledge/builtin.json"))?)?;
                assert_eq!(stored["candidates"][0]["state"], "candidate");
                assert_eq!(stored["proposals"][0]["proposal"]["state"], "pending");
                assert!(!dir.join("knowledge/playbooks.json").exists());
            }
        }
        let grant = s.extra.get_mut("idleFeedback").unwrap();
        grant["mode"] = json!("receive");
        grant["sinceMs"] = json!(now_ms());
        let receive = LocalFeedback::new(&s, "phone", || true).unwrap();
        let report =
            loop_core::engine_host::sync_feedback_only(&engine_root, &dir, &receive).await?;
        assert_eq!(report["ran"], true);
        assert_eq!(report["uploads"]["uploaded"], 0);
        assert_eq!(report["installed"], 0);
        assert_eq!(report["warnings"], json!([]));
        let repeat =
            loop_core::engine_host::sync_feedback_only(&engine_root, &dir, &receive).await?;
        assert_eq!(repeat["reason"], "not_due");
        Ok(())
    }
}
