//! 设置: which model does what (provider, protocol, key, model, price, JSON mode), the model
//! lists of built-in providers, and the cloud-phone AK/SK — all in `~/.loop/settings.json`.
//! Keys go in and never come back out: the UI only sees whether one is set and a masked hint.

use crate::AppState;
use loop_core::settings::{self, BUILTINS, CAPS, Price, Provider, Route, Settings};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::State;

type R<T> = Result<T, String>;
fn e(x: impl std::fmt::Display) -> String {
    x.to_string()
}

fn view(s: &Settings, path: &std::path::Path) -> Value {
    let caps: Vec<Value> = CAPS
        .iter()
        .map(|(id, label, hint, vision)| {
            json!({ "id": id, "label": label, "hint": hint, "vision": vision, "route": s.route(id), "configured": s.configured(id) })
        })
        .collect();
    let providers: serde_json::Map<String, Value> = s
        .providers
        .iter()
        .map(|(id, p)| {
            (id.clone(), json!({
                "name": p.name, "baseUrl": p.base_url, "builtin": p.builtin, "auth": p.auth, "keySet": !p.api_key.is_empty(), "keyHint": settings::mask(&p.api_key),
                // Loop 官方 with the logged-in account's key: not editable while logged in.
                "managedBy": p.extra.get("managedBy"),
            }))
        })
        .collect();
    let catalog: Vec<Value> = BUILTINS
        .iter()
        .map(|b| json!({ "id": b.id, "name": b.name, "baseUrl": b.base_url, "protocol": b.protocol, "json": b.json, "modelsUrl": b.models_url, "keyUrl": b.key_url, "note": b.note }))
        .collect();
    let alma_ready = alma_bundle_ready();
    json!({
        "path": path.display().to_string(),
        "caps": caps,
        "locateOverride": s.models.contains_key("locate"),
        "providers": providers,
        "catalog": catalog,
        "vmaos": { "configured": !s.vmaos.access_key.is_empty() && !s.vmaos.secret_key.is_empty(), "accessKey": settings::mask(&s.vmaos.access_key) },
        // Desktop chat is routed through LOOP's hidden Alma adapter. Legacy agent settings remain separate.
        "harness": "loop",
        "phoneAgentRuntime": s.extra.get("phoneAgentRuntime").and_then(Value::as_str).unwrap_or("alma-mcp"),
        "phoneAgentRuntimeReady": alma_ready,
        "almaNativePassthrough": s.extra.get("almaNativePassthrough").and_then(Value::as_bool).unwrap_or(true),
        "almaCapabilities": {
            "scope": {"threadBound": true, "taskBound": true},
            "expiresInMs": 900000,
            "runtime": "alma",
            "levels": ["loop-read", "loop-host-actions", "computer-workspace", "skills", "mcp-discovery", "task-subagents"],
            "shellBroker": "computer-task-host",
            "databaseWrite": false,
            "deviceExecutor": "loop-host"
        },
        // Applies to the next scheduled review with public research enabled.
        "webResearch": s.web_research(),
    })
}

/// The 对话 engine: "pi" (pi-agent-core: streaming, tools for buttons, skills it loads itself)
/// or "ai-sdk" (the earlier one). The model process picks it up on its next call.
#[tauri::command]
pub fn loop_set_harness(state: State<'_, AppState>, harness: String) -> R<Value> {
    set_harness_impl(&state, harness)
}

#[tauri::command]
pub fn loop_set_phone_agent_runtime(state: State<'_, AppState>, runtime: String) -> R<Value> {
    validate_phone_agent_runtime(&runtime)?;
    if runtime == "alma-mcp" && !alma_bundle_ready() {
        return Err("LOOP harness bundle 尚未构建，不能启用 LOOP MCP 手机 runtime".into());
    }
    let path = state.engine.paths.settings.clone();
    let mut settings = state.engine.settings();
    settings
        .extra
        .insert("phoneAgentRuntime".into(), Value::String(runtime));
    settings::save(&path, &settings).map_err(e)?;
    Ok(view(&settings, &path))
}

fn validate_phone_agent_runtime(runtime: &str) -> R<()> {
    if ["legacy-engine", "alma-mcp"].contains(&runtime) {
        Ok(())
    } else {
        Err(format!("不支持的手机 Agent runtime：{runtime}"))
    }
}

fn alma_bundle_ready() -> bool {
    let Some(bundle) = alma_bundle_path() else {
        return false;
    };
    bundle.join("go").join(format!("alma-server{}", std::env::consts::EXE_SUFFIX)).is_file()
        && bundle.join("runtime").join(format!("node{}", std::env::consts::EXE_SUFFIX)).is_file()
        && bundle.join("lib/server.mjs").is_file()
}

fn alma_bundle_path() -> Option<std::path::PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = std::env::var_os("LOOP_ALMA_BUNDLE") {
        candidates.push(std::path::PathBuf::from(path));
    }
    let repo = crate::engine::repo_dir();
    candidates.push(repo.join("src-tauri/resources/alma-server"));
    if let Some(exe_dir) = std::env::current_exe().ok().and_then(|path| path.parent().map(std::path::Path::to_path_buf)) {
        candidates.push(exe_dir.join("resources/alma-server"));
        candidates.push(exe_dir.join("../Resources/alma-server"));
    }
    candidates.into_iter().find(|path| path.is_dir())
}

#[cfg(test)]
mod phone_runtime_tests {
    use super::{validate_phone_agent_runtime, view};
    use loop_core::settings::Settings;
    use std::path::Path;
    #[test]
    fn accepts_only_known_phone_runtimes() {
        assert!(validate_phone_agent_runtime("legacy-engine").is_ok());
        assert!(validate_phone_agent_runtime("alma-mcp").is_ok());
        assert!(validate_phone_agent_runtime("other").is_err());
    }

    #[test]
    fn alma_bundle_readiness_is_a_separate_gate() {
        assert!(validate_phone_agent_runtime("alma-mcp").is_ok());
    }

    #[test]
    fn missing_runtime_setting_defaults_to_alma_mcp_in_view() {
        let view = view(&Settings::default(), Path::new("/tmp/loop-settings"));
        assert_eq!(view["phoneAgentRuntime"], "alma-mcp");
        assert_eq!(view["almaNativePassthrough"], true);
        assert_eq!(view["almaCapabilities"]["databaseWrite"], false);
    }
}

/// `loop_set_harness` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn set_harness_impl(state: &AppState, harness: String) -> R<Value> {
    if !["pi", "ai-sdk"].contains(&harness.as_str()) {
        return Err(format!("不认识的对话引擎：{harness}"));
    }
    let path = state.engine.paths.settings.clone();
    let mut s = state.engine.settings();
    s.extra.insert("harness".into(), Value::String(harness));
    settings::save(&path, &s).map_err(e)?;
    Ok(view(&s, &path))
}

/// Global web gate for scheduled account research.
/// On unless switched off here; the next task picks it up.
#[tauri::command]
pub fn loop_set_web_research(state: State<'_, AppState>, enabled: bool) -> R<Value> {
    set_web_research_impl(&state, enabled)
}

/// `loop_set_web_research` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn set_web_research_impl(state: &AppState, enabled: bool) -> R<Value> {
    let path = state.engine.paths.settings.clone();
    let mut s = state.engine.settings();
    s.extra.insert("webResearch".into(), Value::Bool(enabled));
    settings::save(&path, &s).map_err(e)?;
    Ok(view(&s, &path))
}

/// 实验引擎配置只在桌面窗口读写，不通过配对端的 dispatch 表。
#[tauri::command]
pub(crate) fn loop_phone_engine_settings(
    state: State<'_, AppState>,
) -> R<crate::phone_engine_settings::View> {
    use crate::phone_engine_settings as config;
    let s = config::load(&state.engine.paths.settings)?;
    Ok(config::view(&s, &config::default_root()))
}

#[tauri::command]
pub(crate) fn loop_set_phone_engine(
    state: State<'_, AppState>,
    enabled: bool,
    routes_path: Option<std::path::PathBuf>,
    acknowledged: bool,
) -> R<crate::phone_engine_settings::View> {
    use crate::phone_engine_settings as config;
    let root = config::default_root();
    let s = config::save_choice(
        &state.engine.paths.settings,
        &root,
        enabled,
        routes_path.map(|path| config::RouteChoice::File { path }),
        acknowledged,
    )?;
    Ok(config::view(&s, &root))
}

#[tauri::command]
pub(crate) fn loop_save_phone_model(
    state: State<'_, AppState>,
    route: Route,
    provider: ProviderInput,
    share_ui_tree: bool,
    screenshots: bool,
) -> R<Value> {
    use crate::phone_engine_settings as config;
    let path = &state.engine.paths.settings;
    let choice = config::RouteChoice::Settings {
        route: Box::new(route),
        provider,
        share_ui_tree,
        screenshots,
    };
    let saved = config::save_choice(
        path,
        &config::default_root(),
        true,
        Some(choice),
        share_ui_tree,
    )?;
    Ok(view(&saved, path))
}

#[tauri::command]
pub(crate) fn loop_reset_locate(state: State<'_, AppState>) -> R<Value> {
    let path = &state.engine.paths.settings;
    let mut s = crate::phone_engine_settings::load(path)?;
    s.models.remove("locate");
    settings::save(path, &s).map_err(e)?;
    Ok(view(&s, path))
}

#[tauri::command]
pub fn loop_settings(state: State<'_, AppState>) -> R<Value> {
    settings_impl(&state)
}

/// Read the Alma-owned MCP registry for the settings UI. Loop still owns the
/// configuration form for its Host MCP servers, while Alma remains the runtime
/// registry and discovery source.
#[tauri::command]
pub async fn loop_alma_mcp_catalog(state: State<'_, AppState>) -> R<Value> {
    let client = state
        .engine
        .agent
        .alma
        .client_for_health(&state.engine)
        .await
        .map_err(e)?;
    client.mcp_servers().await.map_err(e)
}

#[tauri::command]
pub async fn loop_alma_mcp_save(
    state: State<'_, AppState>,
    name: String,
    config: Value,
    id: Option<String>,
) -> R<Value> {
    let client = state
        .engine
        .agent
        .alma
        .client_for_health(&state.engine)
        .await
        .map_err(e)?;
    let body = json!({"name":name,"config":config,"enabled":true});
    if let Some(id) = id.filter(|value| !value.trim().is_empty()) {
        client.update_mcp_server(&id, &body).await.map_err(e)
    } else {
        client.create_mcp_server(&body).await.map_err(e)
    }
}

#[tauri::command]
pub async fn loop_alma_import_plugin_mcps(state: State<'_, AppState>) -> R<Value> {
    let settings_path = state.engine.paths.settings.clone();
    let settings = state.engine.settings();
    let client = state
        .engine
        .agent
        .alma
        .client_for_health(&state.engine)
        .await
        .map_err(e)?;
    let mut imported = Vec::new();
    let mut skipped = Vec::new();
    for (_plugin, name, server, enabled, _approved) in
        loop_core::ext_plugin::plugin_servers(&settings, &settings_path)
    {
        if !enabled {
            skipped.push(name);
            continue;
        }
        let config = json!({"command":server.command,"args":server.args,"env":server.env,"cwd":server.cwd,"url":server.url,"headers":server.headers,"enabled":true});
        let existing = client.mcp_servers().await.map_err(e)?;
        let id = existing
            .as_array()
            .and_then(|items| items.iter().find(|item| item["name"] == name))
            .and_then(|item| item["id"].as_str())
            .map(str::to_owned);
        let saved = if let Some(id) = id {
            client
                .update_mcp_server(&id, &json!({"name":name,"config":config,"enabled":true}))
                .await
        } else {
            client
                .create_mcp_server(&json!({"name":name,"config":config,"enabled":true}))
                .await
        };
        match saved {
            Ok(_) => imported.push(name),
            Err(_) => skipped.push(name),
        }
    }
    Ok(json!({"imported":imported,"skipped":skipped}))
}

#[tauri::command]
pub async fn loop_alma_import_plugins(state: State<'_, AppState>) -> R<Value> {
    let settings_path = state.engine.paths.settings.clone();
    let settings = state.engine.settings();
    let client = state
        .engine
        .agent
        .alma
        .client_for_health(&state.engine)
        .await
        .map_err(e)?;
    let mut imported = Vec::new();
    let mut skipped = Vec::new();
    for plugin in loop_core::ext_plugin::plugins(&settings, &settings_path) {
        if !plugin.enabled {
            skipped.push(plugin.id);
            continue;
        }
        match client.install_plugin(&plugin.dir, "global").await {
            Ok(_) => imported.push(plugin.id),
            Err(_) => skipped.push(plugin.id),
        }
    }
    Ok(json!({"imported":imported,"skipped":skipped}))
}

#[tauri::command]
pub async fn loop_alma_runtime_catalog(state: State<'_, AppState>) -> R<Value> {
    let client = state
        .engine
        .agent
        .alma
        .client_for_health(&state.engine)
        .await
        .map_err(e)?;
    let skills = client.skills().await.map_err(e)?;
    let hooks = client.hooks().await.map_err(e)?;
    let hooks_path = client.hooks_path().await.ok();
    let mcp_servers = client.mcp_servers().await.map_err(e)?;
    Ok(json!({"skills":skills,"hooks":hooks,"hooksPath":hooks_path,"mcpServers":mcp_servers}))
}

#[tauri::command]
pub async fn loop_alma_sync_skills(state: State<'_, AppState>) -> R<Value> {
    let client = state
        .engine
        .agent
        .alma
        .client_for_health(&state.engine)
        .await
        .map_err(e)?;
    let catalog = client.skills().await.map_err(e)?;
    let rows = catalog["skills"].as_array().cloned().unwrap_or_default();
    let local = loop_core::chat::ai_skills(&state.engine.paths.skills, false);
    let mut enabled = Vec::new();
    let mut pending = Vec::new();
    for skill in local {
        let mapped = if skill.id == "phone-execution" {
            "loop-phone-execution".to_owned()
        } else {
            skill.id.clone()
        };
        let id = rows.iter().find_map(|row| {
            (row["id"] == skill.id || row["id"] == mapped || row["name"] == skill.name)
                .then(|| row["id"].as_str().map(str::to_owned))
                .flatten()
        });
        if let Some(id) = id {
            client
                .update_skill(&id, Some(true), None)
                .await
                .map_err(e)?;
            enabled.push(id);
        } else {
            pending.push(skill.id);
        }
    }
    Ok(json!({"enabled":enabled,"pending":pending,"source":"loop-migration"}))
}

#[tauri::command]
pub async fn loop_alma_install_builtin_skills(state: State<'_, AppState>) -> R<Value> {
    let client = state
        .engine
        .agent
        .alma
        .client_for_health(&state.engine)
        .await
        .map_err(e)?;
    let target = client.skills_path().await.map_err(e)?["path"]
        .as_str()
        .ok_or("Alma 没有返回 Skills 目录")?
        .to_owned();
    let source = state.engine.paths.skills.clone();
    let mut copied = 0u32;
    for entry in walkdir::WalkDir::new(&source)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name() == "SKILL.md")
    {
        let relative = entry.path().strip_prefix(&source).map_err(e)?;
        let destination = std::path::Path::new(&target).join(relative);
        if let Some(parent) = destination.parent() {
            std::fs::create_dir_all(parent).map_err(e)?;
        }
        std::fs::copy(entry.path(), destination).map_err(e)?;
        copied += 1;
    }
    let refreshed = client.refresh_skills().await.map_err(e)?;
    Ok(json!({"copied":copied,"path":target,"skills":refreshed}))
}

/// 「今天学了什么」和空闲学习的开关/预算（桌面端设置页用）。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdleLearningView {
    config: loop_core::idle::IdleLearning,
    exploration: Value,
    /// 今天从什么时候开始（毫秒，按预算时区）。
    today_start: i64,
    usage: loop_core::idle::Usage,
    /// 今天还能再跑几条；`None` = 没设上限。
    remaining_today: Option<u32>,
    /// 今天的复验记录，新的在前。
    learned: Vec<loop_core::idle::Learned>,
}

fn idle_learning_view(
    state: &AppState,
    config: loop_core::idle::IdleLearning,
) -> R<IdleLearningView> {
    let today_start =
        loop_core::billing::day_start(loop_core::runlog::now_ms(), crate::engine::BUDGET_TZ_MIN);
    let usage = loop_core::idle::usage_since(&state.engine.store, today_start).map_err(e)?;
    let exploration = crate::idle::exploration_view(&state.engine).map_err(e)?;
    let mut learned =
        loop_core::idle::learned_since(&state.engine.store, today_start).map_err(e)?;
    learned.retain(|r| r.outcome != "queued" && exploration["pending"]["id"] != r.id);
    learned.reverse();
    let left = config.remaining_today(&usage);
    Ok(IdleLearningView {
        config,
        exploration,
        today_start,
        usage,
        remaining_today: (left != u32::MAX).then_some(left),
        learned,
    })
}

fn valid_idle_learning(config: &loop_core::idle::IdleLearning) -> R<()> {
    if config.max_per_window == 0 || config.max_per_window > 10 {
        return Err("一个空闲窗口最多跑 1–10 条".into());
    }
    if !config.daily_cost_cny.is_finite() || config.daily_cost_cny < 0.0 {
        return Err("每天花费上限要填 0 或正数（0 = 不限）".into());
    }
    if config.daily_limit > 999 || config.daily_minutes > 24 * 60 {
        return Err("累计只记录今天，日上限不超过 999 条、1440 分钟".into());
    }
    if config.stale_days.is_some_and(|d| d == 0 || d > 365) {
        return Err("过期天数要填 1–365，或留空用默认（7 天）".into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn loop_idle_learning(state: State<'_, AppState>) -> R<IdleLearningView> {
    idle_learning_impl(&state)
}

pub(crate) fn idle_learning_impl(state: &AppState) -> R<IdleLearningView> {
    let s = crate::phone_engine_settings::load(&state.engine.paths.settings)?;
    let config = loop_core::idle::IdleLearning::from_settings(&s);
    idle_learning_view(state, config)
}

#[tauri::command]
pub(crate) fn loop_set_idle_learning(
    state: State<'_, AppState>,
    config: loop_core::idle::IdleLearning,
) -> R<IdleLearningView> {
    set_idle_learning_impl(&state, config)
}

pub(crate) fn set_idle_learning_impl(
    state: &AppState,
    config: loop_core::idle::IdleLearning,
) -> R<IdleLearningView> {
    let _lock = crate::idle::EDIT.lock().map_err(|_| "空闲设置暂不可用")?;
    valid_idle_learning(&config)?;
    let path = state.engine.paths.settings.clone();
    let mut s = crate::phone_engine_settings::load(&path)?;
    s.extra.insert(
        loop_core::idle::SETTING_KEY.into(),
        serde_json::to_value(&config).map_err(e)?,
    );
    settings::save(&path, &s).map_err(e)?;
    state.engine.orch.stop_idle_checks();
    if !config.enabled {
        loop_core::idle::cancel_exploration(&state.engine.store, None).map_err(e)?;
    }
    idle_learning_view(state, config)
}

/// `loop_settings` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn settings_impl(state: &AppState) -> R<Value> {
    let p = &state.engine.paths.settings;
    Ok(view(&state.engine.settings(), p))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInput {
    id: String,
    name: String,
    base_url: String,
    /// None or "" = keep the saved key.
    api_key: Option<String>,
    #[serde(default)]
    builtin: String,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 40
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

/// Save one capability's model and its provider (key optional: blank keeps the saved one).
#[tauri::command]
pub fn loop_save_model(
    state: State<'_, AppState>,
    cap: String,
    route: Route,
    provider: ProviderInput,
) -> R<Value> {
    save_model_impl(&state, cap, route, provider)
}

/// `loop_save_model` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn save_model_impl(
    state: &AppState,
    cap: String,
    route: Route,
    provider: ProviderInput,
) -> R<Value> {
    if cap == "phone" || cap == "explore" {
        return Err("请在桌面端确认手机模型共享选项".into());
    }
    let path = &state.engine.paths.settings;
    let mut s = crate::phone_engine_settings::load(path)?;
    apply_model(&mut s, cap, route, provider)?;
    settings::save(path, &s).map_err(e)?;
    Ok(view(&s, path))
}

pub(crate) fn apply_model(
    s: &mut Settings,
    cap: String,
    route: Route,
    provider: ProviderInput,
) -> R<()> {
    if !CAPS.iter().any(|(id, ..)| *id == cap) {
        return Err(format!("没有「{cap}」这项"));
    }
    if !valid_id(&provider.id) || route.provider != provider.id {
        return Err("Provider 名字只能用小写字母、数字、- 和 _".into());
    }
    if route.model.trim().is_empty() {
        return Err("还没填模型".into());
    }
    if !matches!(route.protocol.as_str(), "openai" | "anthropic") {
        return Err("Protocol 只能是 openai 或 anthropic".into());
    }
    if cap.starts_with("sma_") && route.protocol != "openai" {
        return Err("SMA 内置 AI 需要 OpenAI 兼容接口".into());
    }
    if !matches!(route.json.as_str(), "object" | "schema" | "none") {
        return Err("Json 只能是 object、schema 或 none".into());
    }
    let pr = route.price;
    if [pr.input, pr.cached_input, pr.output]
        .iter()
        .any(|n| !n.is_finite() || *n < 0.0)
    {
        return Err("价格要填 0 或正数".into());
    }
    let base = provider.base_url.trim().trim_end_matches('/').to_string();
    if !base.is_empty() && !(base.starts_with("https://") || base.starts_with("http://")) {
        return Err("接口地址要以 https:// 开头".into());
    }
    if base.is_empty() && route.protocol != "anthropic" {
        return Err("还没填接口地址（Base URL）".into());
    }
    if provider.id == settings::LOCAL_MODEL_ID
        && (base != settings::LOCAL_MODEL_URL || route.protocol != "openai")
    {
        return Err("本机 llama.cpp 使用本机 8080 端口的 OpenAI 对话接口".into());
    }
    let old = s.providers.remove(&provider.id).unwrap_or_default();
    if cap == "phone"
        && old.base_url.trim_end_matches('/') != base
        && !old.api_key.is_empty()
        && (old.extra.contains_key("managedBy")
            || provider
                .api_key
                .as_deref()
                .is_none_or(|v| v.trim().is_empty()))
    {
        return Err("接口地址已更改，请重新核对并填写对应的密钥".into());
    }
    let typed = provider
        .api_key
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty());
    if let (Some(by), Some(k)) = (old.extra.get("managedBy").and_then(|v| v.as_str()), &typed)
        && *k != old.api_key
    {
        // The balance, the 积分不足 prompt and the bills all follow this account's pool:
        // another key would spend somewhere else, unseen.
        return Err(format!(
            "已登录 Loop 账号（{by}），Loop 官方的密钥由账号自动提供、按账号积分扣费，不能手动改。要用别的密钥，先在「账单与用量」里退出登录"
        ));
    }
    let base = if old.extra.get("managedBy").is_some() && provider.id == "loop" {
        old.base_url.clone()
    } else {
        base
    };
    let key = typed.unwrap_or(old.api_key.clone());
    s.providers.insert(
        provider.id.clone(),
        Provider {
            name: if provider.name.trim().is_empty() {
                provider.id.clone()
            } else {
                provider.name.trim().into()
            },
            base_url: base,
            api_key: key,
            builtin: provider.builtin,
            ..old
        },
    );
    // 设置页只改价格或密钥时保留自定义窗口和思考能力；换模型时不沿用。
    let same = s.models.get(&cap).filter(|o| {
        o.provider == route.provider
            && o.model == route.model.trim()
            && o.protocol == route.protocol
    });
    let thinking = same.map(|o| o.thinking.clone()).unwrap_or_default();
    let context_window = route
        .context_window
        .or_else(|| same.and_then(|o| o.context_window));
    s.models.insert(
        cap,
        Route {
            model: route.model.trim().into(),
            context_window,
            thinking,
            ..route
        },
    );
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    id: String,
    /// Protocol the provider says this model speaks (Loop 官方), if it says.
    protocol: Option<String>,
    /// CNY / 1M tokens, from the provider's list or Loop's reference table.
    price: Option<Price>,
    /// "list" (from the provider) | "ref" (Loop's reference price)
    price_from: Option<&'static str>,
}

fn num(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
}

/// Prices in a model list entry, in CNY / 1M tokens. Understands Loop 官方
/// (`pricing.input_per_million`, USD) and OpenRouter-style (`pricing.prompt`, USD per token).
/// `usd_cny` is what the list says one USD costs (Loop 官方: credits per USD, 1 积分 = ¥1).
/// Loop 官方 entries carry the platform's discount (`discount_ratio`): what is charged is
/// list × rate × discount, so that is the price.
fn listed_price(m: &Value, usd_cny: f64) -> Option<Price> {
    let p = m.get("pricing")?;
    let discount = m
        .get("discount_ratio")
        .or_else(|| m.get("discountRatio"))
        .and_then(num)
        .filter(|d| *d > 0.0 && *d <= 1.0)
        .unwrap_or(1.0);
    let usd_cny = usd_cny * discount;
    if let Some(i) = p.get("input_per_million").and_then(num) {
        let o = p.get("output_per_million").and_then(num).unwrap_or(0.0);
        let c = p.get("cache_read_per_million").and_then(num).unwrap_or(i);
        return Some(Price {
            input: round(i * usd_cny),
            cached_input: round(c * usd_cny),
            output: round(o * usd_cny),
        });
    }
    if let Some(i) = p.get("prompt").and_then(num) {
        let o = p.get("completion").and_then(num).unwrap_or(0.0);
        let c = p.get("input_cache_read").and_then(num).unwrap_or(i);
        return Some(Price {
            input: round(i * 1e6 * usd_cny),
            cached_input: round(c * 1e6 * usd_cny),
            output: round(o * 1e6 * usd_cny),
        });
    }
    None
}

fn round(x: f64) -> f64 {
    (x * 10_000.0).round() / 10_000.0
}

/// Parse a `/models` answer (OpenAI, Anthropic, Gemini-compatible, Loop 官方) into chat models.
/// `usd_cny` is the fallback rate; a list that says its own (`creditsPerUsd`) wins.
pub fn parse_models(body: &Value, usd_cny: f64) -> Vec<ModelInfo> {
    let usd_cny = body
        .get("creditsPerUsd")
        .or_else(|| body.get("credits_per_usd"))
        .and_then(num)
        .filter(|r| *r > 0.0)
        .unwrap_or(usd_cny);
    let list = body
        .get("data")
        .or_else(|| body.get("models"))
        .and_then(|d| d.as_array())
        .cloned()
        .unwrap_or_default();
    let mut out: Vec<ModelInfo> = list
        .iter()
        .filter(|m| {
            m.get("mode")
                .and_then(|x| x.as_str())
                .map(|x| x == "chat")
                .unwrap_or(true)
        })
        .filter_map(|m| {
            let id = m
                .get("id")
                .or_else(|| m.get("name"))
                .and_then(|x| x.as_str())?;
            let id = id.strip_prefix("models/").unwrap_or(id).to_string();
            let listed = listed_price(m, usd_cny);
            let refp = if listed.is_none() {
                settings::ref_price(&id)
            } else {
                None
            };
            Some(ModelInfo {
                protocol: m.get("protocol").and_then(|x| x.as_str()).map(String::from),
                price_from: if listed.is_some() {
                    Some("list")
                } else if refp.is_some() {
                    Some("ref")
                } else {
                    None
                },
                price: listed.or(refp),
                id,
            })
        })
        .collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out.dedup_by(|a, b| a.id == b.id);
    out
}

/// A provider's model list. Built-ins with a public list (Loop 官方) need no key; others use
/// the key typed in the form or the saved one.
#[tauri::command]
pub async fn loop_list_models(
    state: State<'_, AppState>,
    provider_id: String,
    base_url: String,
    protocol: String,
    api_key: Option<String>,
) -> R<Vec<ModelInfo>> {
    list_models_impl(&state, provider_id, base_url, protocol, api_key).await
}

/// `loop_list_models` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn list_models_impl(
    state: &AppState,
    provider_id: String,
    base_url: String,
    protocol: String,
    api_key: Option<String>,
) -> R<Vec<ModelInfo>> {
    let s = state.engine.settings();
    let saved = s.providers.get(&provider_id);
    let key = api_key
        .filter(|k| !k.trim().is_empty())
        .map(|k| k.trim().to_string())
        .or_else(|| saved.map(|p| p.api_key.clone()))
        .unwrap_or_default();
    let public = settings::builtin(&provider_id)
        .map(|b| b.models_url)
        .filter(|u| !u.is_empty());
    let base = base_url.trim().trim_end_matches('/');
    let url = match public {
        Some(u) => u.to_string(),
        None if base.is_empty() && protocol == "anthropic" => {
            "https://api.anthropic.com/v1/models?limit=1000".into()
        }
        None if base.is_empty() => return Err("先填接口地址（Base URL）".into()),
        None if protocol == "anthropic" => {
            format!("{}/v1/models?limit=1000", base.trim_end_matches("/v1"))
        }
        None => format!("{base}/models"),
    };
    let local = provider_id == settings::LOCAL_MODEL_ID;
    if local && (base != settings::LOCAL_MODEL_URL || protocol != "openai") {
        return Err("请检查本机 llama.cpp 地址和协议".into());
    }
    if public.is_none() && key.is_empty() && !local {
        return Err("先填 API Key，才能查模型列表".into());
    }
    let _ = rustls::crypto::ring::default_provider().install_default();
    let mut builder = reqwest::Client::builder();
    if local {
        builder = builder
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none());
    }
    let client = builder
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(e)?;
    let mut req = client.get(&url).header("User-Agent", "Loop");
    if public.is_none() && !key.is_empty() {
        let bearer = saved.map(|p| p.auth == "bearer").unwrap_or(false);
        req = if protocol == "anthropic" && !bearer {
            req.header("x-api-key", &key)
                .header("anthropic-version", "2023-06-01")
        } else {
            req.bearer_auth(&key)
        };
    }
    let res = req.send().await.map_err(|x| {
        format!(
            "连不上 {url}：{}",
            if x.is_timeout() {
                "超时".to_string()
            } else {
                x.to_string()
            }
        )
    })?;
    let code = res.status();
    let text = res.text().await.map_err(e)?;
    if !code.is_success() {
        let why = match code.as_u16() {
            401 | 403 => "Key 不对或没有权限",
            404 => "这家没有提供模型列表",
            429 => "请求太频繁",
            _ => "服务端出错",
        };
        return Err(format!(
            "拿不到模型列表（HTTP {}，{why}）。可以直接手动填模型名和价格",
            code.as_u16()
        ));
    }
    let body: Value = serde_json::from_str(&text)
        .map_err(|_| "模型列表不是 JSON，可以直接手动填模型名".to_string())?;
    let list = parse_models(&body, s.usd_cny);
    if list.is_empty() {
        return Err("列表是空的，可以直接手动填模型名".into());
    }
    Ok(list)
}

/// Keep the saved Loop 官方 routes at what the platform charges now: read the catalog and put
/// its price (list × rate × the platform discount from the staff console) on every route that
/// uses Loop 官方. Discounts change on the platform side, so this runs at start and then every
/// few hours. Returns the capabilities whose price changed.
pub async fn refresh_loop_prices(path: &std::path::Path) -> anyhow::Result<Vec<String>> {
    let s = settings::load(path)?;
    if !s.models.values().any(|r| r.provider == "loop") {
        return Ok(vec![]);
    }
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()?;
    let body: Value = client
        .get(settings::LOOP_CATALOG)
        .header("User-Agent", "Loop")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let list = parse_models(&body, s.usd_cny);
    anyhow::ensure!(!list.is_empty(), "Loop 官方的模型目录是空的");
    // Load again right before writing: the user may have saved something meanwhile.
    let mut s = settings::load(path)?;
    let mut changed = vec![];
    for (cap, r) in s.models.iter_mut().filter(|(_, r)| r.provider == "loop") {
        if let Some(p) = list.iter().find(|m| m.id == r.model).and_then(|m| m.price)
            && p != r.price
        {
            log::info!(
                "Loop 官方 price for {cap} ({}): {:?} → {:?}",
                r.model,
                r.price,
                p
            );
            r.price = p;
            changed.push(cap.clone());
        }
    }
    if !changed.is_empty() {
        settings::save(path, &s)?;
    }
    Ok(changed)
}

// ---- 云机（vmaos） ----

/// Whether AK/SK are set (never returns them).
#[tauri::command]
pub fn loop_cloud_status(state: State<'_, AppState>) -> R<Value> {
    cloud_status_impl(&state)
}

/// `loop_cloud_status` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn cloud_status_impl(state: &AppState) -> R<Value> {
    let s = state.engine.settings();
    let ok = !s.vmaos.access_key.is_empty() && !s.vmaos.secret_key.is_empty();
    Ok(
        json!({ "configured": ok, "accessKey": settings::mask(&s.vmaos.access_key), "path": state.engine.paths.settings.display().to_string() }),
    )
}

/// Save AK/SK into the settings file (this computer only). Checks the SK format first.
#[tauri::command]
pub fn loop_set_cloud_keys(
    state: State<'_, AppState>,
    access_key: String,
    secret_key: String,
) -> R<()> {
    let (ak, sk) = (access_key.trim().to_string(), secret_key.trim().to_string());
    if ak.is_empty() || sk.is_empty() {
        return Err("AK 和 SK 都要填".into());
    }
    loop_device::vmaos::Client::new(loop_device::vmaos::Credentials {
        access_key: ak.clone(),
        secret_key: sk.clone(),
        base_url: loop_device::vmaos::BASE_URL.into(),
    })
    .map_err(e)?;
    let path = state.engine.paths.settings.clone();
    let mut s = state.engine.settings();
    s.vmaos.access_key = ak;
    s.vmaos.secret_key = sk;
    settings::save(&path, &s).map_err(e)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn context_window_stays_only_on_the_same_route() {
        let mut s = Settings::default();
        let mut save = |model: &str, context_window| {
            let route = Route {
                provider: "gw".into(),
                model: model.into(),
                protocol: "openai".into(),
                json: "object".into(),
                context_window,
                ..Default::default()
            };
            let provider = ProviderInput {
                id: "gw".into(),
                name: "网关".into(),
                base_url: "https://example.org/v1".into(),
                api_key: None,
                builtin: String::new(),
            };
            apply_model(&mut s, "reply".into(), route, provider).unwrap();
            s.models["reply"].context_window
        };
        assert_eq!(save("long", Some(1_000_000)), Some(1_000_000));
        assert_eq!(save("long", None), Some(1_000_000));
        assert_eq!(save("short", None), None);
    }

    #[test]
    fn idle_learning_settings_require_sane_bounds() {
        use loop_core::idle::IdleLearning;
        assert!(valid_idle_learning(&IdleLearning::default()).is_ok());
        assert!(
            valid_idle_learning(&IdleLearning {
                max_per_window: 0,
                ..Default::default()
            })
            .is_err()
        );
        assert!(
            valid_idle_learning(&IdleLearning {
                max_per_window: 11,
                ..Default::default()
            })
            .is_err()
        );
        assert!(
            valid_idle_learning(&IdleLearning {
                daily_cost_cny: -1.0,
                ..Default::default()
            })
            .is_err()
        );
        assert!(
            valid_idle_learning(&IdleLearning {
                daily_cost_cny: f64::NAN,
                ..Default::default()
            })
            .is_err()
        );
        assert!(
            valid_idle_learning(&IdleLearning {
                daily_limit: 1000,
                ..Default::default()
            })
            .is_err()
        );
        assert!(
            valid_idle_learning(&IdleLearning {
                daily_minutes: 1441,
                ..Default::default()
            })
            .is_err()
        );
        assert!(
            valid_idle_learning(&IdleLearning {
                stale_days: Some(0),
                ..Default::default()
            })
            .is_err()
        );
        assert!(
            valid_idle_learning(&IdleLearning {
                stale_days: Some(366),
                ..Default::default()
            })
            .is_err()
        );
        let tuned = IdleLearning {
            enabled: false,
            max_per_window: 2,
            daily_limit: 10,
            daily_cost_cny: 1.5,
            daily_minutes: 30,
            stale_days: Some(3),
        };
        assert!(valid_idle_learning(&tuned).is_ok());
    }

    #[test]
    fn parses_loop_official_list() {
        let body = json!({ "object": "list", "data": [
            { "id": "claude-haiku-5-5", "protocol": "anthropic", "mode": "chat", "pricing": { "input_per_million": 0.1, "output_per_million": 0.5, "cache_read_per_million": 0.01 } },
            { "id": "gpt-image-2", "protocol": "openai", "mode": "image_generation", "pricing": { "per_image": 0.27 } },
            { "id": "glm-5.3", "protocol": "openai", "mode": "chat", "pricing": { "input_per_million": 1.111111, "output_per_million": 3.888889 } }
        ]});
        let l = parse_models(&body, 7.2);
        assert_eq!(
            l.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["claude-haiku-5-5", "glm-5.3"]
        );
        // The platform catalog: its own rate, and each model's discount.
        let cat = json!({ "creditsPerUsd": 7.2, "currency": "USD", "models": [
            { "id": "deepseek-v4.1-flash-1017", "mode": "chat", "discount_ratio": 0.6, "pricing": { "input_per_million": 0.3, "output_per_million": 1.2, "cache_read_per_million": 0.006 } },
            { "id": "claude-opus-5-5", "mode": "chat", "discount_ratio": 0.9, "pricing": { "input_per_million": 4, "output_per_million": 20, "cache_read_per_million": 0.2 } }
        ]});
        let c = parse_models(&cat, 1.0);
        assert_eq!(c[0].id, "claude-opus-5-5");
        assert_eq!(
            c[0].price,
            Some(Price {
                input: 25.92,
                cached_input: 1.296,
                output: 129.6
            })
        );
        assert_eq!(
            c[1].price,
            Some(Price {
                input: 1.296,
                cached_input: 0.0259,
                output: 5.184
            })
        );
        // Matches the reference table Loop ships with (rounded to 4 decimals).
        let r = settings::ref_price("claude-opus-5-5").unwrap();
        assert_eq!(c[0].price, Some(r));
        assert_eq!(l[0].protocol.as_deref(), Some("anthropic"));
        assert_eq!(
            l[0].price,
            Some(Price {
                input: 0.72,
                cached_input: 0.072,
                output: 3.6
            })
        );
        assert_eq!(l[1].price.unwrap().cached_input, l[1].price.unwrap().input);
    }

    #[test]
    fn parses_openai_and_gemini_lists() {
        let l = parse_models(
            &json!({ "data": [{ "id": "models/gemini-3.1-pro" }, { "id": "qwen-vl-max", "object": "model" }] }),
            7.2,
        );
        assert_eq!(l[0].id, "gemini-3.1-pro");
        assert!(l[0].price.is_none());
        assert_eq!(l[1].price_from, Some("ref"));
        let or = parse_models(
            &json!({ "data": [{ "id": "x", "pricing": { "prompt": "0.000001", "completion": "0.000002" } }] }),
            7.0,
        );
        assert_eq!(
            or[0].price,
            Some(Price {
                input: 7.0,
                cached_input: 7.0,
                output: 14.0
            })
        );
    }
}

/// Against the live catalog, on a copy of a settings file:
/// `LOOP_SETTINGS_COPY=/tmp/s.json cargo test -p echo-hand refresh_live -- --ignored --nocapture`.
#[cfg(test)]
#[tokio::test]
#[ignore]
async fn refresh_live() {
    let path =
        std::path::PathBuf::from(std::env::var("LOOP_SETTINGS_COPY").expect("LOOP_SETTINGS_COPY"));
    let before = settings::load(&path).unwrap();
    let changed = refresh_loop_prices(&path).await.unwrap();
    let after = settings::load(&path).unwrap();
    for (cap, r) in &after.models {
        println!(
            "{cap:<8} {:<10} {:<28} {:?} -> {:?}",
            r.provider, r.model, before.models[cap].price, r.price
        );
    }
    println!("changed: {changed:?}");
    assert!(
        refresh_loop_prices(&path).await.unwrap().is_empty(),
        "a second run changes nothing"
    );
}
