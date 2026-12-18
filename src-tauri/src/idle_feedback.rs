//! 本地回流联调：宿主只转发签名后的三种请求，不允许引擎指定主机、端口、代理或重定向。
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
}

fn consent(s: &Settings, scope: &str) -> Option<Consent> {
    let c: Consent = serde_json::from_value(s.extra.get("idleFeedback")?.clone()).ok()?;
    (IdleLearning::from_settings(s).enabled
        && c.enabled
        && !scope.is_empty()
        && c.scope == scope
        && c.port >= 1024
        && matches!(c.mode.as_str(), "aggregate" | "samples")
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
    if path == "/v1/evolution/ingest" {
        if body.len() > 256 * 1024 {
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
        return body.is_empty()
            && query.len() <= 256
            && query
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_.=&".contains(&c));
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
        (self.still_idle)().then(||json!({"mode": self.grant.mode,"sinceMs":self.grant.since_ms,"port":self.grant.port,"skillTrials":self.grant.skill_trials}))
    }
    fn request(&self, params: Value) -> BoxFut<'_, Result<Value>> {
        Box::pin(async move {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Request {
                path: String,
                body: String,
                key_id: String,
                at: String,
                signature: String,
            }
            let r: Request = serde_json::from_value(params)?;
            ensure!(permitted(&r.path, &r.body, &self.grant), "不允许的回流请求");
            let _ = rustls::crypto::ring::default_provider().install_default();
            let client = reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(4))
                .build()?;
            let url = format!("http://127.0.0.1:{}{}", self.grant.port, r.path);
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
            ensure!(response.status().is_success(), "回流服务未成功应答");
            let mut data = Vec::new();
            while let Some(chunk) = response.chunk().await? {
                ensure!(data.len() + chunk.len() <= 1024 * 1024, "回流应答过大");
                data.extend_from_slice(&chunk);
            }
            ensure!((self.still_idle)(), "空闲窗口已关闭");
            Ok(serde_json::from_slice(&data)?)
        })
    }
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
        let dir = root.join("tmp/evolution-smoke/idle");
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
        Ok(())
    }
}
