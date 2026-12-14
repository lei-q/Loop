//! 桌面手机办事的引擎选择；设置界面和任务启动共用同一套校验。

use loop_core::settings::{self, Settings};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

const SWITCH: &str = "experimentalPhoneEngine";
const ROUTES: &str = "engineRoutes";
const MANAGED: &str = "phoneEngineManagedModel";
const PICK_ROUTES: &str = "请选择模型路由 JSON 文件";
type Result<T> = std::result::Result<T, String>;

pub(crate) struct EngineConfig {
    pub root: PathBuf,
    pub routes: Value,
}

#[derive(Deserialize)]
#[serde(tag = "source", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub(crate) enum RouteChoice {
    File { path: PathBuf },
    Settings { provider_id: String, model: String, confirmed_base_url: String, screenshots: bool, share_ui_tree: bool },
}

/// 只保存选择和同意记录，不复制供应商密钥。
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ManagedModel {
    provider_id: String,
    model: String,
    confirmed_base_url: String,
    screenshots: bool,
    acknowledged_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct View {
    enabled: bool,
    source: &'static str,
    model: Option<ManagedModel>,
    routes_path: Option<PathBuf>,
    error: Option<String>,
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.trim().is_empty())
}

fn path_value(s: &Settings, key: &str) -> Option<PathBuf> {
    s.extra.get(key).and_then(nonempty).map(PathBuf::from)
}

fn enabled(s: &Settings) -> bool {
    match s.extra.get(SWITCH) {
        Some(value) => value.as_bool() == Some(true),
        None => path_value(s, "engine").is_some() && path_value(s, ROUTES).is_some(),
    }
}

fn has_entry(root: &Path) -> bool {
    root.join("scripts/host/engine-main.ts").is_file()
        || root.join(if cfg!(windows) { "loop-engine.exe" } else { "loop-engine" }).is_file()
}

pub(crate) fn default_root() -> PathBuf {
    let executable_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf));
    if cfg!(debug_assertions) {
        let source = crate::engine::repo_dir().join("engine");
        if source.join("scripts/host/engine-main.ts").is_file() {
            return source;
        }
    }
    executable_dir.unwrap_or_default()
}

pub(crate) fn load(path: &Path) -> Result<Settings> {
    settings::load(path).map_err(|_| "无法读取 Loop 设置，请检查设置文件".into())
}

fn base_url(raw: &str) -> Result<String> {
    let invalid = "请使用 HTTPS 接口或本机 HTTP 接口，地址中不能包含凭据、查询参数或片段";
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| invalid)?;
    let host = url.host_str().ok_or(invalid)?;
    let local = host == "localhost" || host == "[::1]" || host.parse::<std::net::Ipv4Addr>().is_ok_and(|ip| ip.is_loopback());
    if !(url.scheme() == "https" || (local && url.scheme() == "http"))
        || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some()
    {
        return Err(invalid.into());
    }
    let base = url.as_str().trim_end_matches('/');
    Ok(base.strip_suffix("/chat/completions").unwrap_or(base).trim_end_matches('/').into())
}

fn managed_routes(s: &Settings, model: ManagedModel) -> Result<Value> {
    let provider = s.providers.get(&model.provider_id).ok_or("找不到已选供应商，请重新选择")?;
    if [&model.provider_id, &provider.builtin].iter().any(|id| settings::builtin(id).is_some_and(|b| b.protocol == "anthropic")) {
        return Err("手机引擎仅支持 OpenAI Chat Completions 兼容接口".into());
    }
    if provider.api_key.trim().is_empty() || provider.base_url.trim().is_empty() {
        return Err("请先在「用哪个模型」中填写供应商的接口地址和 API Key".into());
    }
    if model.model.trim().is_empty() || model.acknowledged_at.trim().is_empty() {
        return Err("请填写执行模型并确认数据共享选项".into());
    }
    let url = base_url(&provider.base_url)?;
    if url != model.confirmed_base_url {
        return Err("供应商接口地址已变更，请重新确认数据共享选项".into());
    }
    Ok(serde_json::json!({
        "consent": { "uiTree": true, "screenshots": model.screenshots, "acknowledgedAt": model.acknowledged_at },
        "endpoints": { "main": { "baseUrl": url, "apiKey": provider.api_key.trim() } },
        "roles": { "execution_decision": { "endpoint": "main", "model": model.model.trim(), "vision": model.screenshots } }
    }))
}

fn file_routes(s: &Settings) -> Result<Value> {
    let path = path_value(s, ROUTES).ok_or(PICK_ROUTES)?;
    if !path.is_file() {
        return Err("找不到模型路由文件，请重新选择".into());
    }
    let bytes = std::fs::read(path).map_err(|_| "无法读取模型路由文件，请重新选择")?;
    let routes: Value = serde_json::from_slice(&bytes).map_err(|_| "模型路由文件不是有效的 JSON")?;
    let consent = &routes["consent"];
    if !consent["screenshots"].is_boolean() || !consent["uiTree"].is_boolean()
        || nonempty(&consent["acknowledgedAt"]).is_none()
    {
        return Err("模型路由需要明确设置截图、界面文字的共享选项和确认日期".into());
    }
    let roles = &routes["roles"];
    let route = roles.get("execution_decision").unwrap_or(&roles["default"]);
    let endpoint = nonempty(&route["endpoint"]).and_then(|name| routes["endpoints"].get(name));
    if nonempty(&route["model"]).is_none() || !endpoint.is_some_and(|endpoint| {
        nonempty(&endpoint["apiKey"]).is_some()
            && nonempty(&endpoint["baseUrl"])
                .and_then(|url| reqwest::Url::parse(url.trim()).ok())
                .is_some_and(|url| matches!(url.scheme(), "http" | "https") && url.has_host())
    }) {
        return Err("模型路由缺少可用的执行模型、服务地址或 API Key".into());
    }
    Ok(routes)
}

fn saved_model(s: &Settings) -> Result<Option<ManagedModel>> {
    s.extra.get(MANAGED).map(|value| serde_json::from_value(value.clone())
        .map_err(|_| "手机执行模型配置损坏，请重新选择".to_owned())).transpose()
}

pub(crate) fn resolve(s: &Settings, default_root: &Path) -> Result<Option<EngineConfig>> {
    if !enabled(s) {
        return Ok(None);
    }
    let routes = match saved_model(s)? {
        Some(model) => managed_routes(s, model)?,
        None => file_routes(s)?,
    };
    let root = path_value(s, "engine").unwrap_or_else(|| default_root.to_path_buf());
    let root = root.canonicalize().ok().filter(|root| has_entry(root))
        .ok_or("找不到新手机引擎入口，请检查应用安装或引擎目录")?;
    Ok(Some(EngineConfig { root, routes }))
}

pub(crate) fn view(s: &Settings, default_root: &Path) -> View {
    let routes_path = path_value(s, ROUTES);
    View {
        enabled: enabled(s),
        source: if !s.extra.contains_key(MANAGED) && routes_path.is_some() { "file" } else { "settings" },
        model: saved_model(s).ok().flatten(),
        routes_path,
        error: resolve(s, default_root).err(),
    }
}

pub(crate) fn save_choice(
    path: &Path, default_root: &Path, enable: bool, routes: Option<RouteChoice>, acknowledged: bool,
) -> Result<View> {
    let mut s = load(path)?;
    s.extra.insert(SWITCH.into(), Value::Bool(enable));
    if enable {
        if !acknowledged {
            return Err("请先确认模型服务的数据共享说明".into());
        }
        match routes.ok_or("请选择模型或路由文件")? {
            RouteChoice::File { path } => {
                if !path.is_absolute() {
                    return Err("请选择模型路由 JSON 文件，或填写绝对路径".into());
                }
                s.extra.remove(MANAGED);
                s.extra.insert(ROUTES.into(), serde_json::json!(path));
            }
            RouteChoice::Settings { provider_id, model, confirmed_base_url, screenshots, share_ui_tree } => {
                if !share_ui_tree {
                    return Err("请先确认允许向所选供应商发送任务和界面文字".into());
                }
                let choice = ManagedModel {
                    provider_id,
                    model: model.trim().into(),
                    confirmed_base_url: base_url(&confirmed_base_url)?,
                    screenshots,
                    acknowledged_at: chrono::Utc::now().to_rfc3339(),
                };
                s.extra.insert(MANAGED.into(), serde_json::json!(choice));
            }
        }
        resolve(&s, default_root)?;
    }
    settings::save(path, &s).map_err(|_| "无法保存 Loop 设置，请检查文件写入权限")?;
    Ok(view(&s, default_root))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn routes_default_to_legacy_and_preserve_explicit_choices() {
        let mut s = Settings::default();
        let unused = Path::new("unused");
        assert!(resolve(&s, unused).unwrap().is_none());
        s.extra.insert("engine".into(), json!("old-engine"));
        s.extra.insert("engineRoutes".into(), json!("old-routes.json"));
        assert!(enabled(&s));
        s.extra.insert(SWITCH.into(), json!(false));
        assert!(resolve(&s, unused).unwrap().is_none());
        s.extra.insert(SWITCH.into(), json!(true));
        s.extra.remove("engineRoutes");
        assert_eq!(resolve(&s, unused).err().as_deref(), Some("请选择模型路由 JSON 文件"));
    }

    use std::fs;
    struct TestDir(PathBuf);
    impl Drop for TestDir {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }
    fn fixture() -> TestDir {
        let dir = TestDir(std::env::temp_dir().join(loop_core::runlog::new_id("engine-settings")));
        let scripts = dir.0.join("scripts/host");
        fs::create_dir_all(&scripts).unwrap();
        fs::write(scripts.join("engine-main.ts"), "").unwrap();
        dir
    }

    #[test]
    fn managed_route_reuses_provider_without_copying_key() {
        let TestDir(ref dir) = fixture();
        let path = dir.join("settings.json");
        fs::write(&path, json!({
            "providers": { "demo": { "baseUrl": "https://example.invalid/v1/", "apiKey": "fixture-first" } },
            "experimentalPhoneEngine": true,
            "engineRoutes": "unused.json",
            "phoneEngineManagedModel": {
                "providerId": "demo", "model": "test-model", "confirmedBaseUrl": "https://example.invalid/v1",
                "screenshots": false, "acknowledgedAt": "2026-12-14"
            }
        }).to_string()).unwrap();
        let mut s = load(&path).unwrap();
        let config = resolve(&s, dir).unwrap().unwrap();
        assert_eq!(config.routes["roles"], json!({
            "execution_decision": { "endpoint": "main", "model": "test-model", "vision": false }
        }));
        assert_eq!(config.routes["endpoints"]["main"]["apiKey"], "fixture-first");
        assert_eq!(config.routes["endpoints"]["main"]["baseUrl"], "https://example.invalid/v1");
        assert_eq!(config.routes["consent"]["uiTree"], true);
        assert_eq!(config.routes["consent"]["screenshots"], false);
        assert!(!serde_json::to_string(&view(&s, dir)).unwrap().contains("fixture-first"));
        s.providers.get_mut("demo").unwrap().api_key = "fixture-next".into();
        assert_eq!(resolve(&s, dir).unwrap().unwrap().routes["endpoints"]["main"]["apiKey"], "fixture-next");
    }

    fn choice(url: &str, share: bool) -> Option<RouteChoice> {
        Some(serde_json::from_value(json!({
            "source": "settings", "providerId": "demo", "model": " test-model ",
            "confirmedBaseUrl": url, "screenshots": true, "shareUiTree": share
        })).unwrap())
    }

    #[test]
    fn switching_sources_keeps_the_file_and_never_falls_back_to_it() {
        let TestDir(ref dir) = fixture();
        let path = dir.join("settings.json");
        let file = dir.join("models.json");
        let url = "https://example.invalid/v1";
        let original = json!({
            "consent":{"screenshots":false,"uiTree":true,"acknowledgedAt":"2026-12-14"},
            "endpoints":{"fake":{"baseUrl":url,"apiKey":"fixture"}},
            "roles":{"default":{"endpoint":"fake","model":"from-file"}}
        });
        fs::write(&file, serde_json::to_vec(&original).unwrap()).unwrap();
        let mut s = Settings::default();
        s.fill_defaults();
        s.extra.insert("engine".into(), json!(dir));
        s.extra.insert(ROUTES.into(), json!(file));
        s.extra.insert("harness".into(), json!("ai-sdk"));
        s.providers.insert("demo".into(), settings::Provider {
            base_url: format!("{url}/chat/completions/"), api_key: "fixture-key".into(), ..Default::default()
        });
        settings::save(&path, &s).unwrap();
        assert_eq!(view(&s, dir).source, "file");
        assert_eq!(resolve(&s, dir).unwrap().unwrap().routes, original);
        let before = fs::read(&path).unwrap();
        for (routes, ack) in [(choice(url, false), true), (choice(url, true), false),
                              (choice("https://other.invalid/v1", true), true), (None, true)] {
            assert!(save_choice(&path, dir, true, routes, ack).is_err());
            assert_eq!(fs::read(&path).unwrap(), before);
        }
        let v = save_choice(&path, dir, true, choice(url, true), true).unwrap();
        assert!(v.enabled && v.error.is_none());
        assert_eq!(v.source, "settings");
        assert_eq!(v.routes_path.as_ref(), Some(&file));
        assert!(!serde_json::to_string(&v).unwrap().contains("fixture-key"));
        let mut saved = load(&path).unwrap();
        assert_eq!(saved.extra["harness"], "ai-sdk");
        assert_eq!(saved.models, s.models);
        assert!(!serde_json::to_string(&saved.extra[MANAGED]).unwrap().contains("fixture-key"));
        let config = resolve(&saved, dir).unwrap().unwrap();
        assert_eq!(config.routes["consent"]["screenshots"], true);
        assert_eq!(config.routes["roles"]["execution_decision"]["vision"], true);
        assert_eq!(config.routes["roles"]["execution_decision"]["model"], "test-model");
        assert!(nonempty(&config.routes["consent"]["acknowledgedAt"]).is_some());
        saved.providers.get_mut("demo").unwrap().base_url = "https://other.invalid/v1".into();
        assert!(resolve(&saved, dir).is_err());
        saved.extra.insert(MANAGED.into(), Value::Null);
        assert!(resolve(&saved, dir).is_err());
        let off = save_choice(&path, dir, false, None, false).unwrap();
        assert!(!off.enabled && off.model.is_some());
        let v = save_choice(&path, dir, true, Some(RouteChoice::File { path: file }), true).unwrap();
        assert_eq!(v.source, "file");
        assert_eq!(resolve(&load(&path).unwrap(), dir).unwrap().unwrap().routes, original);
    }

    #[test]
    fn invalid_provider_or_model_never_changes_the_saved_choice() {
        let TestDir(ref dir) = fixture();
        let path = dir.join("settings.json");
        let url = "https://example.invalid/v1";
        for (base, key, builtin) in [
            (url, " ", ""), (url, "test", "anthropic"), ("http://example.invalid/v1", "test", ""),
            ("https://example.invalid/v1?key=test", "test", ""), ("not-a-url", "test", ""),
        ] {
            let before = serde_json::to_vec(&json!({"providers": {"demo": {
                "baseUrl": base, "apiKey": key, "builtin": builtin
            }}})).unwrap();
            fs::write(&path, &before).unwrap();
            assert!(save_choice(&path, dir, true, choice(base, true), true).is_err());
            assert_eq!(fs::read(&path).unwrap(), before);
        }
        let local = "http://127.0.0.1:8080/v1";
        fs::write(&path, serde_json::to_vec(&json!({"providers": {"demo": {
            "baseUrl": local, "apiKey": "test"
        }}})).unwrap()).unwrap();
        let mut empty = choice(local, true);
        if let Some(RouteChoice::Settings { model, .. }) = &mut empty { model.clear(); }
        assert!(save_choice(&path, dir, true, empty, true).is_err());
        save_choice(&path, dir, true, choice(local, true), true).unwrap();
        let mut s = load(&path).unwrap();
        s.providers.remove("demo");
        assert!(view(&s, dir).error.is_some());
    }

    #[test]
    fn saves_only_valid_confirmed_choices_and_keeps_other_settings() {
        let fixture = fixture();
        let dir = fixture.0.clone();
        let path = dir.join("settings.json");
        let routes = dir.join("models.json");
        let original = r#"{"webResearch":false}"#;
        fs::write(&path, original).unwrap();
        fs::write(&routes, "{").unwrap();
        assert!(save_choice(&path, &dir, true, Some(RouteChoice::File { path: routes.clone() }), true).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
        fs::write(&routes, r#"{
            "consent":{"screenshots":false,"uiTree":false,"acknowledgedAt":"2026-12-14"},
            "endpoints":{"fake":{"baseUrl":"https://example.invalid/v1","apiKey":"fixture"}},
            "roles":{"default":{"endpoint":"fake","model":"fixture"}}
        }"#).unwrap();
        assert!(save_choice(&path, &dir, true, Some(RouteChoice::File { path: routes.clone() }), false).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
        assert!(save_choice(&path, &dir, true, Some(RouteChoice::File { path: routes.clone() }), true).unwrap().enabled);
        let s = load(&path).unwrap();
        let config = resolve(&s, &dir).unwrap().unwrap();
        assert_eq!(config.root, dir.canonicalize().unwrap());
        assert_eq!(config.routes["roles"]["default"]["model"], "fixture");
        fs::remove_file(&routes).unwrap();
        assert!(resolve(&s, &dir).is_err());
        let off = save_choice(&path, &dir, false, None, false).unwrap();
        assert!(!off.enabled);
        assert_eq!(off.routes_path.as_deref(), Some(routes.as_path()));
        let s = load(&path).unwrap();
        assert!(resolve(&s, &dir).unwrap().is_none());
        assert!(!s.web_research());
        assert_eq!(path_value(&s, ROUTES), Some(routes));
    }
}
