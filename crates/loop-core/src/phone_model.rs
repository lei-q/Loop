//! Desktop and MCP share the phone model selection and data sharing checks.
//! Resolved routes contain credentials. Pass them only to the local engine.
use crate::settings::{self, Settings};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::PathBuf;

type Result<T> = std::result::Result<T, String>;

pub const SWITCH: &str = "experimentalPhoneEngine";
pub const ROUTES: &str = "engineRoutes";
const MANAGED: &str = "phoneEngineManagedModel";
const PICK_ROUTES: &str = "请选择模型路由 JSON 文件";
pub const CONSENT: &str = "phoneEngineConsent";
pub const SOURCE: &str = "phoneEngineSource";

/// 只保存选择和同意记录，不复制供应商密钥。
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ManagedModel {
    provider_id: String,
    model: String,
    #[serde(default = "openai")]
    protocol: String,
    confirmed_base_url: String,
    screenshots: bool,
    acknowledged_at: String,
}

fn openai() -> String {
    "openai".into()
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.trim().is_empty())
}

pub fn path_value(s: &Settings, key: &str) -> Option<PathBuf> {
    s.extra.get(key).and_then(nonempty).map(PathBuf::from)
}

pub fn explicitly_disabled(s: &Settings) -> bool {
    s.extra
        .get(SWITCH)
        .is_some_and(|v| v.as_bool() != Some(true))
}

pub fn enabled(s: &Settings) -> bool {
    match s.extra.get(SWITCH) {
        Some(value) => value.as_bool() == Some(true),
        None => path_value(s, "engine").is_some() && path_value(s, ROUTES).is_some(),
    }
}

fn base_url(raw: &str) -> Result<String> {
    let invalid = "请使用 HTTPS 接口或本机 HTTP 接口，地址中不能包含凭据、查询参数或片段";
    let url = url::Url::parse(raw.trim()).map_err(|_| invalid)?;
    let host = url.host_str().ok_or(invalid)?;
    let local = host == "localhost"
        || host == "[::1]"
        || host
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|ip| ip.is_loopback());
    if !(url.scheme() == "https" || (local && url.scheme() == "http"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid.into());
    }
    let base = url.as_str().trim_end_matches('/');
    Ok(base
        .strip_suffix("/chat/completions")
        .unwrap_or(base)
        .trim_end_matches('/')
        .into())
}

/// Resolve one optional SMA AI route from the normal Loop model settings.
/// SMA agents use OpenAI-compatible chat / images contracts. A missing key or
/// an Anthropic-only route leaves the capability unavailable so the script can
/// use its documented fallback instead of receiving a misleading endpoint.
fn sma_ai_route(
    s: &Settings,
    cap: &str,
    endpoint_name: &str,
    vision: bool,
) -> Result<Option<(Value, Value)>> {
    let Some(route) = s.route(cap) else {
        return Ok(None);
    };
    if route.protocol != "openai" || route.model.trim().is_empty() {
        return Ok(None);
    }
    let Some(provider) = s.providers.get(&route.provider) else {
        return Ok(None);
    };
    let key = provider.api_key.trim();
    if key.is_empty() {
        return Ok(None);
    }
    let url = base_url(&provider.base_url)?;
    let mut endpoint = json!({
        "baseUrl": url,
        "apiKey": key,
        "protocol": "openai",
        "auth": if provider.auth == "x-api-key" { "x-api-key" } else { "bearer" },
    });
    if matches!(route.json.as_str(), "schema" | "object") {
        endpoint["json"] = json!(route.json);
    }
    if provider.builtin == "loop" {
        endpoint["appId"] = json!(
            provider
                .extra
                .get("appId")
                .and_then(nonempty)
                .unwrap_or("loop")
        );
    }
    let role = json!({
        "endpoint": endpoint_name,
        "model": route.model.trim(),
        "vision": vision,
        "maxTokens": 4096,
    });
    Ok(Some((endpoint, role)))
}

/// 模型只从 phone 路由读取；同意记录限定允许发送的目的地。
fn managed_routes(s: &Settings, consent: ManagedModel) -> Result<Value> {
    let route = s.route("phone").ok_or("请配置手机操作模型")?;
    if route.provider != consent.provider_id
        || route.model != consent.model
        || route.protocol != consent.protocol
    {
        return Err("手机模型已更改，请重新确认共享选项".into());
    }
    let provider = s
        .providers
        .get(&route.provider)
        .ok_or("找不到已选供应商，请重新选择")?;
    let anthropic = route.protocol == "anthropic";
    if !anthropic
        && (route.protocol != "openai"
            || provider.builtin == "anthropic"
            || route.provider == "anthropic")
    {
        return Err("请核对手机模型的接口协议".into());
    }
    let local = route.provider == settings::LOCAL_MODEL_ID
        && !anthropic
        && provider.base_url.trim_end_matches('/') == settings::LOCAL_MODEL_URL;
    let key = if local && provider.api_key.is_empty() {
        "local"
    } else {
        provider.api_key.trim()
    };
    if key.is_empty() || route.model.trim().is_empty() || consent.acknowledged_at.trim().is_empty()
    {
        return Err("请填写手机操作模型、API Key 并确认共享选项".into());
    }
    let url = base_url(&provider.base_url)?;
    if url != consent.confirmed_base_url {
        return Err("供应商接口地址已变更，请重新确认数据共享选项".into());
    }
    let mut endpoint = serde_json::json!({
        "baseUrl": url, "apiKey": key, "protocol": route.protocol,
        "auth": if anthropic && provider.auth != "bearer" { "x-api-key" } else { "bearer" }
    });
    if route.provider == "loop" {
        endpoint["appId"] = serde_json::json!(
            provider
                .extra
                .get("appId")
                .and_then(nonempty)
                .unwrap_or("loop")
        );
    }
    let mut role = serde_json::json!({ "endpoint": "main", "model": route.model.trim(), "vision": consent.screenshots, "maxTokens": 4096 });
    if !anthropic && matches!(route.json.as_str(), "schema" | "object") {
        endpoint["json"] = serde_json::json!(route.json);
    }
    if route.price.input > 0.0 || route.price.output > 0.0 {
        role["price"] = serde_json::json!({ "input": route.price.input / s.usd_cny, "output": route.price.output / s.usd_cny });
    }
    let mut endpoints = serde_json::Map::new();
    endpoints.insert("main".into(), endpoint);
    let mut roles = serde_json::Map::new();
    roles.insert("execution_decision".into(), role.clone());
    roles.insert("learning".into(), role);

    for (cap, name, needs_screenshot) in [
        ("sma_text", "sma_text", false),
        ("sma_vision", "sma_vision", true),
        ("sma_image", "sma_image", false),
    ] {
        if needs_screenshot && !consent.screenshots {
            continue;
        }
        if let Some((endpoint, role)) = sma_ai_route(s, cap, name, needs_screenshot)? {
            endpoints.insert(name.into(), endpoint);
            roles.insert(name.into(), role);
        }
    }

    Ok(serde_json::json!({
        "consent": { "uiTree": true, "screenshots": consent.screenshots, "acknowledgedAt": consent.acknowledged_at },
        "endpoints": endpoints,
        // learning 复用同一个手机模型：运行后的记忆反思走它，独立上下文。
        "roles": roles
    }))
}

fn file_routes(s: &Settings) -> Result<Value> {
    let path = path_value(s, ROUTES).ok_or(PICK_ROUTES)?;
    if !path.is_file() {
        return Err("找不到模型路由文件，请重新选择".into());
    }
    let bytes = std::fs::read(path).map_err(|_| "无法读取模型路由文件，请重新选择")?;
    let routes: Value =
        serde_json::from_slice(&bytes).map_err(|_| "模型路由文件不是有效的 JSON")?;
    let consent = &routes["consent"];
    if !consent["screenshots"].is_boolean()
        || !consent["uiTree"].is_boolean()
        || nonempty(&consent["acknowledgedAt"]).is_none()
    {
        return Err("模型路由需要明确设置截图、界面文字的共享选项和确认日期".into());
    }
    let roles = &routes["roles"];
    let route = roles.get("execution_decision").unwrap_or(&roles["default"]);
    let endpoint = nonempty(&route["endpoint"]).and_then(|name| routes["endpoints"].get(name));
    if nonempty(&route["model"]).is_none()
        || !endpoint.is_some_and(|endpoint| {
            nonempty(&endpoint["apiKey"]).is_some()
                && nonempty(&endpoint["baseUrl"])
                    .and_then(|url| url::Url::parse(url.trim()).ok())
                    .is_some_and(|url| matches!(url.scheme(), "http" | "https") && url.has_host())
        })
    {
        return Err("模型路由缺少可用的执行模型、服务地址或 API Key".into());
    }
    Ok(routes)
}

fn saved_model(s: &Settings) -> Result<Option<ManagedModel>> {
    s.extra
        .get(CONSENT)
        .or_else(|| s.extra.get(MANAGED))
        .map(|value| {
            serde_json::from_value(value.clone())
                .map_err(|_| "手机执行模型配置损坏，请重新选择".to_owned())
        })
        .transpose()
}

pub fn use_file(s: &Settings) -> bool {
    match s.extra.get(SOURCE) {
        Some(value) => value == "file",
        None => {
            !s.extra.contains_key(MANAGED)
                && !s.extra.contains_key(CONSENT)
                && path_value(s, ROUTES).is_some()
        }
    }
}

pub fn resolve(s: &Settings) -> Result<Option<Value>> {
    if !enabled(s) {
        return Ok(None);
    }
    let routes = if use_file(s) {
        file_routes(s)?
    } else {
        managed_routes(s, saved_model(s)?.ok_or(PICK_ROUTES)?)?
    };
    Ok(Some(routes))
}

pub fn screenshots(s: &Settings) -> bool {
    saved_model(s).ok().flatten().is_some_and(|c| c.screenshots)
}

pub fn select_managed(s: &mut Settings, screenshots: bool, acknowledged_at: String) -> Result<()> {
    let r = s.route("phone").ok_or("请配置手机操作模型")?;
    let consent = ManagedModel {
        provider_id: r.provider.clone(),
        model: r.model.clone(),
        protocol: r.protocol.clone(),
        confirmed_base_url: base_url(
            &s.providers
                .get(&r.provider)
                .ok_or("找不到已选供应商，请重新选择")?
                .base_url,
        )?,
        screenshots,
        acknowledged_at,
    };
    s.extra.insert(CONSENT.into(), serde_json::json!(consent));
    s.extra.remove(MANAGED);
    s.extra
        .insert(SOURCE.into(), Value::String("settings".into()));
    Ok(())
}
